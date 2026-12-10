//! Files this binary carries and then runs, unpacked where only the user can
//! write, and checked before they are used.
//!
//! The shared temp directory will not do: whoever makes the directory first
//! owns what every later user runs from it. So a tree lives under the user's
//! own cache directory, in directories made owner-only. The cache directory
//! itself has to be the user's or root's, and one that others cannot write
//! unless it is sticky: in any other, another user could move the tree aside
//! and put one of theirs in its place. Below it, a directory that is a
//! link, belongs to another user or can be written by others is refused; a
//! file is used only if it is a plain file of this user, with the mode it was
//! written with and the SHA-256 the build recorded, and is written again
//! otherwise. Each file is written under a name of its own that nobody can
//! tell in advance, then renamed into place, so a name holds a whole file or
//! the old one. Two runs that fill one tree at once therefore need no lock:
//! each places whole files, the same ones, and neither waits for the other.
//! A run that is killed between writing a file and renaming it leaves its
//! staging file; a run that fills the tree removes the staging files there
//! that are older than any fill in progress can be ([`STALE_STAGING`]), and
//! no other.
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
//! the process, and one line for each tree names the directory that was
//! refused. A program that the system will not start from the cache
//! directory (one mounted noexec) is unpacked there too
//! ([`retry_in_temporary`]). The directory goes when the process ends
//! ([`remove_temporary`]), after the programs started from it are stopped
//! and once no unpack is under way; from then on the process unpacks nothing
//! into a temporary directory, so a task that outlives the command leaves
//! none behind.
//!
//! A program is looked at once more just before it is started
//! ([`still_private`]): the directories from the cache directory down to the
//! program, and the program's own file.
//!
//! Windows has no owner or mode to read here: there the checks are that each
//! directory is a real directory, and the protection is the access list
//! `%LOCALAPPDATA%` hands down.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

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
/// A staging file last written this long ago was left by a run that was
/// killed: a fill writes each of its own and renames it within seconds.
const STALE_STAGING: Duration = Duration::from_secs(60 * 60);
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

/// The temporary directory of a process, once the cache directory could not
/// be used ([`unpack`]), and the trees whose line about it was printed.
struct Temporary {
    dir: Option<tempfile::TempDir>,
    said: BTreeSet<String>,
    /// The process is ending: the directory was removed, and none is made.
    closed: bool,
}

type Slot = std::sync::Mutex<Temporary>;

const fn empty_slot() -> Slot {
    std::sync::Mutex::new(Temporary {
        dir: None,
        said: BTreeSet::new(),
        closed: false,
    })
}

/// The one of this process.
static TEMPORARY: Slot = empty_slot();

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
/// the content of an entry that has to be written. With no `home` the tree
/// is below the user's cache directory, and below a temporary directory of
/// this process when that one cannot be used. A `home` that is given is the
/// only place: a tree that cannot be unpacked below it is an error.
pub fn unpack(
    home: Option<&Path>,
    tree: &Tree,
    mut read: impl FnMut(&Entry) -> Result<Vec<u8>>,
) -> Result<PathBuf> {
    match home {
        Some(home) => below(home, tree, read).map_err(|refused| refused.error(tree)),
        None => unpack_or_temporary(cache_home().as_deref(), tree, &mut read, &TEMPORARY),
    }
}

/// The tree below the cache directory `home`. That directory itself is the
/// platform's, made as the platform makes it, and taken only if no other
/// user can replace what is put in it ([`checked_home`]); everything below
/// is made and checked ([`unpack_below`]).
fn below(
    home: &Path,
    tree: &Tree,
    read: impl FnMut(&Entry) -> Result<Vec<u8>>,
) -> Result<PathBuf, Refused> {
    let _ = std::fs::create_dir_all(home);
    checked_home(home).map_err(|why| Refused::Unsafe(home.to_path_buf(), why))?;
    let root = unpack_below(home, tree, read)?;
    remember(home, &root);
    Ok(root)
}

/// [`unpack`] for the user's cache directory when that is `home`, or for a
/// user who has none; `slot` holds the temporary directory.
fn unpack_or_temporary(
    home: Option<&Path>,
    tree: &Tree,
    read: &mut dyn FnMut(&Entry) -> Result<Vec<u8>>,
    slot: &Slot,
) -> Result<PathBuf> {
    let refused = match home.map(|home| below(home, tree, &mut *read)) {
        Some(Ok(root)) => return Ok(root),
        Some(Err(refused)) => refused,
        None => Refused::NoCache,
    };
    let reason = refused.reason();
    unpack_temporary(tree, read, slot, &reason).ok_or_else(|| refused.error(tree))
}

/// The tree in the temporary directory of `slot`, or None when no such
/// directory can be had. The first time for a tree, one line says that it
/// runs from there and `reason`, why.
fn unpack_temporary(
    tree: &Tree,
    read: &mut dyn FnMut(&Entry) -> Result<Vec<u8>>,
    slot: &Slot,
    reason: &str,
) -> Option<PathBuf> {
    // One directory for the process, made owner-only by this call alone,
    // under a name nobody can tell in advance. It is checked on every call
    // and never made again under its name: when it is gone, or is no longer
    // a directory of this user that no one else can write, as a cleaner of
    // the temp directory or another user there can leave it, the process
    // makes another one, and what is under the old name is left alone.
    let temporary = {
        let mut kept = slot.lock().unwrap_or_else(|e| e.into_inner());
        if kept.closed {
            return None;
        }
        if kept
            .dir
            .as_ref()
            .is_none_or(|dir| checked_dir(dir.path()).is_err())
        {
            let mut builder = tempfile::Builder::new();
            builder.prefix("dcl-scene-cli-");
            #[cfg(unix)]
            builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
            let old = std::mem::replace(&mut kept.dir, builder.tempdir().ok());
            drop(old.map(tempfile::TempDir::keep));
        }
        kept.dir.as_ref().map(|dir| dir.path().to_path_buf())
    };
    let temporary = temporary?;
    let root = unpack_below(&temporary, tree, read).ok()?;
    remember(&temporary, &root);
    // Once for each tree: each is unpacked again by every run, and the
    // directory that was refused may be its own.
    let mut kept = slot.lock().unwrap_or_else(|e| e.into_inner());
    if kept.said.insert(tree.name.to_string()) {
        crate::ux::note_instead(format!(
            "{} runs from a temporary folder, unpacked again by every run: {reason}",
            tree.what
        ));
    }
    Some(root)
}

/// Where a program of `tree` runs from once the system has refused to start
/// `bin`, the one unpacked below the user's cache directory (`denied`: a
/// cache directory on a file system mounted noexec does that): the same tree
/// in the temporary directory of this process, with one line. None for any
/// other error, for a `bin` that is already there, and when that directory
/// cannot be had: the first error then stands.
pub fn retry_in_temporary(
    tree: &Tree,
    read: impl FnMut(&Entry) -> Result<Vec<u8>>,
    bin: &Path,
    denied: std::io::ErrorKind,
) -> Option<PathBuf> {
    retry_in(tree, read, bin, denied, &TEMPORARY)
}

/// [`retry_in_temporary`] for the temporary directory of `slot`.
fn retry_in(
    tree: &Tree,
    mut read: impl FnMut(&Entry) -> Result<Vec<u8>>,
    bin: &Path,
    denied: std::io::ErrorKind,
    slot: &Slot,
) -> Option<PathBuf> {
    if denied != std::io::ErrorKind::PermissionDenied || in_slot(slot, bin) {
        return None;
    }
    let dir = bin.parent().unwrap_or(bin);
    let reason = format!(
        "the system does not start programs from {} (permission denied, as a folder mounted \
         noexec gives)",
        dir.display()
    );
    unpack_temporary(tree, &mut read, slot, &reason)
}

/// What a preview does about an embedded program that could not be unpacked
/// anywhere (`failed`): the `program` on PATH runs in its place, or none
/// does and the preview is `off` that much. One line says which and why:
/// what failed, its cause, and what there is to do.
pub fn stand_in(tree: &Tree, program: &str, off: &str, failed: &anyhow::Error) -> Option<PathBuf> {
    let on_path = crate::exec_file::on_path(program);
    let (bin, line) = stand_in_for(tree, program, off, failed, on_path);
    crate::ux::note_stderr(line);
    bin
}

/// [`stand_in`] for what PATH has (`on_path`): what runs, and the line. The
/// line has the error's first step and then the tree's `without`.
fn stand_in_for(
    tree: &Tree,
    program: &str,
    off: &str,
    failed: &anyhow::Error,
    on_path: Option<PathBuf>,
) -> (Option<PathBuf>, String) {
    let mut why = crate::ux::headline(failed);
    let cause = crate::ux::sanitize(&crate::ux::concise_cause(failed));
    if !why.contains(&cause) {
        why.push_str(&format!(" ({cause})"));
    }
    let to_do = match crate::ux::first_step(failed).filter(|step| step != tree.without) {
        Some(step) => format!("{step}; {}", tree.without),
        None => tree.without.to_string(),
    };
    match on_path {
        Some(path) => {
            let line = format!(
                "{why} \u{2014} running {} in its place ({to_do})",
                path.display()
            );
            (Some(path), line)
        }
        None => {
            let line = format!("{off} \u{2014} {why}, and PATH has no {program} ({to_do})");
            (None, line)
        }
    }
}

/// Whether `path` is below the temporary directory of [`unpack`].
pub(crate) fn in_temporary(path: &Path) -> bool {
    in_slot(&TEMPORARY, path)
}

fn in_slot(slot: &Slot, path: &Path) -> bool {
    let kept = slot.lock().unwrap_or_else(|e| e.into_inner());
    kept.dir
        .as_ref()
        .is_some_and(|dir| path.starts_with(dir.path()))
}

/// Removes the temporary directory of [`unpack`], when this process made
/// one: what it holds is not used after the process ends. The programs
/// started from it are stopped first ([`crate::children::stop_all`]): a
/// system that keeps a running program's file would keep the directory. An
/// unpack that is under way on another thread is waited for, and none begins
/// in a temporary directory afterwards: a build that returned its error
/// while the compiler was still being unpacked would otherwise have the
/// directory filled, or made again, after it was removed.
pub fn remove_temporary() {
    remove_slot(&TEMPORARY);
}

fn remove_slot(slot: &Slot) {
    let _unpacked = UNPACKING.lock().unwrap_or_else(|e| e.into_inner());
    let mut kept = slot.lock().unwrap_or_else(|e| e.into_inner());
    kept.closed = true;
    drop(kept.dir.take());
}

/// The trees this process unpacked: the directory each is below (a cache
/// directory or the temporary one) and its root.
static UNPACKED: std::sync::Mutex<Vec<(PathBuf, PathBuf)>> = std::sync::Mutex::new(Vec::new());

fn remember(home: &Path, root: &Path) {
    let mut unpacked = UNPACKED.lock().unwrap_or_else(|e| e.into_inner());
    let known = (home.to_path_buf(), root.to_path_buf());
    if !unpacked.contains(&known) {
        unpacked.push(known);
    }
}

/// Looks once more at a program that [`unpack`] placed, just before it is
/// started: between the unpack and the start a preview builds the scene, and
/// what was checked then has to hold now. The directory the tree is below,
/// every directory from there down to the program, and the program's file
/// are taken as [`unpack`] took them. A `bin` that is not below a tree of
/// this process (one the user named, one on PATH) is not looked at.
pub fn still_private(bin: &Path) -> std::io::Result<()> {
    let unpacked = UNPACKED.lock().unwrap_or_else(|e| e.into_inner());
    let Some((home, _)) = unpacked.iter().find(|(_, root)| bin.starts_with(root)) else {
        return Ok(());
    };
    // Not the kind a refused start has: this one is not tried again from
    // the temporary directory as a program on a noexec mount is.
    let changed = |path: &Path, why: &Unsafe| {
        let why = match why {
            Unsafe::NotMade(e) => format!("is no longer there ({e})"),
            other => other.said().0,
        };
        std::io::Error::other(format!(
            "{} {why}: it changed after it was unpacked and checked",
            path.display()
        ))
    };
    // The temporary directory is this process's own, owner-only; a cache
    // directory may be root's, or sticky.
    let temporary = in_temporary(home);
    match temporary {
        true => checked_dir(home),
        false => checked_home(home),
    }
    .map_err(|why| changed(home, &why))?;
    let below: Vec<&Path> = bin
        .ancestors()
        .skip(1)
        .take_while(|dir| *dir != home)
        .collect();
    for dir in below.into_iter().rev() {
        checked_dir(dir).map_err(|why| changed(dir, &why))?;
    }
    owned_file(bin).map_err(|why| changed(bin, &why))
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
    let inside = dirs.iter().filter(|dir| dir.starts_with(&root));
    match fill(&root, inside, tree.entries, read) {
        Ok(()) => Ok(root),
        Err(e) => Err(Refused::NotFilled(root, e)),
    }
}

/// Why a directory cannot hold a tree.
enum Unsafe {
    NotMade(std::io::Error),
    NotADirectory,
    NotAFile,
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
            Unsafe::NotAFile => ("is not a plain file".to_string(), true),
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

/// Takes the cache directory `home` only if it is a directory (a link to one
/// will do: the platform or the user put it there) that this user or root
/// owns, and that no one else can write unless it is sticky, as the shared
/// temp directory is: in a sticky directory only the owner of an entry can
/// rename or remove it. One that is not there is not judged: what could not
/// be made below it says so.
fn checked_home(home: &Path) -> Result<(), Unsafe> {
    let meta = match std::fs::metadata(home) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(Unsafe::NotMade(e)),
    };
    if !meta.is_dir() {
        return Err(Unsafe::NotADirectory);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != euid() && meta.uid() != 0 {
            return Err(Unsafe::AnotherUsers);
        }
        if meta.mode() & 0o022 != 0 && meta.mode() & 0o1000 == 0 {
            return Err(Unsafe::OthersWrite);
        }
    }
    Ok(())
}

/// Takes `file` only if it is a plain file (not a link) of this user that no
/// one else can write.
fn owned_file(file: &Path) -> Result<(), Unsafe> {
    let meta = std::fs::symlink_metadata(file).map_err(Unsafe::NotMade)?;
    if !meta.is_file() {
        return Err(Unsafe::NotAFile);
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

/// Leaves every entry in place and verified: nothing is written, or removed,
/// when the seal stands; otherwise what a killed run left in `dirs`, the
/// directories of the tree, is removed ([`sweep_stale_staging`]), each file is
/// hashed and the ones that fail written. Another process may be doing the
/// same in the same tree: each file is placed whole, by either.
fn fill<'a>(
    root: &Path,
    dirs: impl Iterator<Item = &'a PathBuf>,
    entries: &[Entry],
    mut read: impl FnMut(&Entry) -> Result<Vec<u8>>,
) -> Result<()> {
    let sealed = root.join(SEAL);
    let stands = |seal: String| std::fs::read_to_string(&sealed).is_ok_and(|kept| kept == seal);
    if seal(root, entries).is_some_and(stands) {
        return Ok(());
    }
    sweep_stale_staging(dirs, SystemTime::now());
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

/// Removes from `dirs` the staging files
/// ([`crate::exec_file::is_staging_name`]) last written more than
/// [`STALE_STAGING`] before `now`: what a run killed between writing a file
/// and renaming it left there. A younger one may be a file another process
/// is writing at this moment, and stays; so does one whose age cannot be
/// told (a time after `now`). Only plain files go: a link under a staging
/// name is never followed.
fn sweep_stale_staging<'a>(dirs: impl Iterator<Item = &'a PathBuf>, now: SystemTime) {
    for dir in dirs {
        let Ok(listing) = std::fs::read_dir(dir) else {
            continue;
        };
        for found in listing.flatten() {
            let stale = || {
                let meta = found.metadata().ok().filter(|meta| meta.is_file())?;
                let age = now.duration_since(meta.modified().ok()?).ok()?;
                Some(age > STALE_STAGING)
            };
            if crate::exec_file::is_staging_name(&found.file_name().to_string_lossy())
                && stale() == Some(true)
            {
                let _ = std::fs::remove_file(found.path());
            }
        }
    }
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

/// What each tree this binary unpacks and runs has to stand, for the tests of
/// each to run on the real one: `read` is the tree's own.
#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used, reason = "called by tests only")]
pub(crate) mod scenarios {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    type Read<'a> = &'a dyn Fn(&Entry) -> Result<Vec<u8>>;

    /// The file to tamper with: the program, if the tree has one.
    fn subject<'a>(tree: &'a Tree) -> &'a Entry<'a> {
        let program = tree.entries.iter().find(|entry| entry.executable);
        program.unwrap_or(&tree.entries[0])
    }

    /// What the size check alone let through: a tree that is the user's, with
    /// a file of the right size and other content, sealed or not.
    pub(crate) fn same_size_other_content_is_written_again(tree: &Tree, read: Read) {
        let home = tempfile::tempdir().unwrap();
        let unpack = || unpack(Some(home.path()), tree, |entry| read(entry)).unwrap();
        let root = unpack();
        let entry = subject(tree);
        let path = root.join(entry.rel);
        let good = std::fs::read(&path).unwrap();
        let planted: Vec<u8> = good.iter().map(|byte| !byte).collect();
        let sealed = std::fs::metadata(&path).unwrap().modified().unwrap();
        for seal_stays in [true, false] {
            std::fs::write(&path, &planted).unwrap();
            // Written after the seal: the file's time no longer matches it.
            let later = sealed + std::time::Duration::from_secs(5);
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(later).unwrap();
            drop(file);
            if !seal_stays {
                std::fs::remove_file(root.join(SEAL)).unwrap();
            }
            assert_eq!(std::fs::metadata(&path).unwrap().len(), entry.size);
            assert_eq!(unpack(), root);
            assert!(std::fs::read(&path).unwrap() == good, "{}", entry.rel);
            assert!(intact(&path, entry));
        }
    }

    /// A directory of the path that others can write: the error names it and
    /// the steps, and nothing is read or written.
    pub(crate) fn a_directory_others_can_write_is_refused(tree: &Tree) {
        for mode in [0o777, 0o770] {
            let home = tempfile::tempdir().unwrap();
            let dir = home.path().join(APP);
            std::fs::create_dir(&dir).unwrap();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
            let refused = unpack(Some(home.path()), tree, |entry| {
                panic!("{} was read for a directory that is refused", entry.rel)
            });
            let rendered = crate::ux::render(&refused.unwrap_err(), false, false);
            let what = format!(
                "Error: {} has no safe place to be unpacked: {} can be written by other users\n",
                tree.what,
                dir.display()
            );
            assert!(rendered.starts_with(&what), "{rendered}");
            let remove = format!("try: remove {}: the next run makes it again", dir.display());
            assert!(rendered.contains(&remove), "{rendered}");
            assert!(
                rendered.contains(&format!("try: {}", tree.without)),
                "{rendered}"
            );
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        }
    }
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
            let root = unpack(Some(home), &tree, |entry| {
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

    /// A cache directory that cannot be used, and none at all: the tree is
    /// unpacked into a directory of this process, owner-only, through the
    /// same checks, once.
    #[test]
    fn a_cache_that_cannot_be_used_gives_way_to_a_temporary_directory_once() {
        let files = Files::new();
        let entries = files.entries();
        let tree = Tree {
            what: "the embedded tool",
            name: "tool",
            key: "1.0-abc",
            entries: &entries,
            without: "to go without, pass --no-tool",
        };
        // A slot of this test's own: the one of the process is other tests' too.
        let slot = empty_slot();
        let written = std::cell::RefCell::new(Vec::new());
        let unpack = |home: Option<&Path>| {
            written.borrow_mut().clear();
            let mut read = |entry: &Entry| {
                written.borrow_mut().push(entry.rel.to_string());
                let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
                Ok(file.expect("an entry of the tree").1.clone())
            };
            unpack_or_temporary(home, &tree, &mut read, &slot).unwrap()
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
        assert!(in_slot(&slot, &third) && !in_slot(&slot, &second));
        assert!(!in_temporary(&third), "the slot of the process is another");
        std::fs::remove_dir_all(&again).unwrap();

        // One line for each tree, once: a second tree that lands there is
        // said too, and neither is said again.
        let said = || slot.lock().unwrap().said.clone();
        assert_eq!(said(), BTreeSet::from(["tool".to_string()]));
        let other = Tree {
            name: "other-tool",
            what: "the other embedded tool",
            ..tree_of(&entries)
        };
        let mut read = |entry: &Entry| {
            let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
            Ok(file.expect("an entry of the tree").1.clone())
        };
        let elsewhere = unpack_or_temporary(None, &other, &mut read, &slot).unwrap();
        assert!(elsewhere.starts_with(&last) && elsewhere != third);
        let both = ["other-tool", "tool"].map(str::to_string);
        assert_eq!(said(), BTreeSet::from(both));
        remove_slot(&slot);
        assert!(!last.exists());
    }

    /// A tree named "tool" of `entries`.
    fn tree_of<'a>(entries: &'a [Entry<'a>]) -> Tree<'a> {
        Tree {
            what: "the embedded tool",
            name: "tool",
            key: "1.0-abc",
            entries,
            without: "to go without, pass --no-tool",
        }
    }

    /// A run killed between writing a file and renaming it leaves the
    /// staging file. A run that fills the tree removes the ones that are old,
    /// and nothing else: a fresh one may be a file another run is writing at
    /// this moment, a name that is not a staging name stays, and a link is
    /// not followed. A tree whose seal stands is not touched at all.
    #[test]
    fn a_fill_removes_old_staging_files_and_leaves_a_fresh_one() {
        let home = tempfile::tempdir().unwrap();
        let files = Files::new();
        let (root, _) = files.unpack(home.path()).unwrap();
        let lib = root.join("lib");
        let stage = |name: &str| {
            let staged = crate::exec_file::write_private_beside(&lib, name, b"half", false);
            staged.unwrap().keep().unwrap()
        };
        let aged = |path: &Path, age: Duration| {
            let file = std::fs::File::options().write(true).open(path).unwrap();
            file.set_modified(SystemTime::now() - age).unwrap();
        };
        let old = [
            root.join("bin/.tool.Ab12Cd.tmp"),
            root.join(".verified.x9Y8z7.tmp"),
            stage("a.d.ts"),
        ];
        let fresh = [root.join("bin/.tool.Fr35hh.tmp"), stage("a.d.ts")];
        let just_under = root.join("lib/.a.d.ts.Ju5tUn.tmp");
        let not_staging = [
            root.join("lib/.a.d.ts.notes.tmp"),
            root.join("lib/a.d.ts.Ab12Cd.tmp"),
            root.join("bin/.tool..tmp"),
        ];
        let ahead = root.join("bin/.tool.Ah3ad0.tmp");
        let all = [&old[..], &fresh[..], &not_staging[..]].concat();
        for path in all.iter().chain([&just_under, &ahead]) {
            std::fs::write(path, "half a file").unwrap();
        }
        for path in old.iter().chain(&not_staging) {
            aged(path, STALE_STAGING + Duration::from_secs(60));
        }
        aged(&just_under, STALE_STAGING - Duration::from_secs(60));
        // A time after now, as a clock set back leaves: its age is not known.
        let file = std::fs::File::options().write(true).open(&ahead).unwrap();
        file.set_modified(SystemTime::now() + STALE_STAGING * 3)
            .unwrap();
        drop(file);
        let victim = home.path().join("victim");
        std::fs::write(&victim, "kept").unwrap();
        aged(&victim, STALE_STAGING * 2);
        let link = root.join("bin/.tool.Zz00Zz.tmp");
        std::os::unix::fs::symlink(&victim, &link).unwrap();

        // The seal stands: the tree is used as it is, nothing in it is touched.
        let (_, written) = files.unpack(home.path()).unwrap();
        assert!(written.is_empty(), "{written:?}");
        assert!(old.iter().all(|path| path.exists()));

        std::fs::remove_file(root.join("package.json")).unwrap();
        let (_, written) = files.unpack(home.path()).unwrap();
        assert_eq!(written, ["package.json"]);
        for path in &old {
            assert!(!path.exists(), "{path:?} was left by a killed run");
        }
        for path in fresh.iter().chain([&just_under, &ahead]) {
            assert!(path.exists(), "{path:?} may be a file in use");
        }
        for path in &not_staging {
            assert!(path.exists(), "{path:?} is not a staging name");
        }
        assert!(link.is_symlink(), "a link is not followed or removed");
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "kept");
        let lock = std::fs::read_dir(&root).unwrap().flatten();
        let names: Vec<_> = lock.map(|found| found.file_name()).collect();
        assert!(!names.iter().any(|name| name == ".lock"), "{names:?}");
    }

    /// Two runs that fill one tree at once: neither waits for the other, each
    /// places whole files, and the tree both leave is the verified one. The
    /// first is held inside its fill, where it has read a file and not yet
    /// written it, until the second has filled the whole tree.
    #[test]
    fn two_fills_of_one_tree_at_once_do_not_wait_for_each_other() {
        let home = tempfile::tempdir().unwrap();
        let files = Files::new();
        let entries = files.entries();
        let root = home.path().join("tree");
        let dirs = [root.clone(), root.join("bin"), root.join("lib")];
        for dir in &dirs {
            private_dir(dir).map_err(|_| "not made").unwrap();
        }
        let content = |entry: &Entry| {
            let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
            file.expect("an entry of the tree").1.clone()
        };
        let (reading, first_reads) = std::sync::mpsc::channel();
        let (go_on, released) = std::sync::mpsc::channel::<()>();
        let within = Duration::from_secs(30);
        std::thread::scope(|scope| {
            let (root, dirs, entries, content) = (&root, &dirs, &entries, &content);
            let first = scope.spawn(move || {
                let mut held = false;
                fill(root, dirs.iter(), entries, |entry| {
                    if !std::mem::replace(&mut held, true) {
                        reading.send(()).unwrap();
                        released
                            .recv_timeout(within)
                            .expect("the second fill waited");
                    }
                    Ok(content(entry))
                })
            });
            first_reads
                .recv_timeout(within)
                .expect("the first fill began");
            let mut written = Vec::new();
            let second = fill(root, dirs.iter(), entries, |entry| {
                written.push(entry.rel.to_string());
                Ok(content(entry))
            });
            second.expect("the second fill is done while the first is held");
            assert_eq!(written.len(), 3, "it wrote the whole tree: {written:?}");
            for entry in entries {
                assert!(intact(&root.join(entry.rel), entry), "{}", entry.rel);
            }
            go_on.send(()).unwrap();
            first.join().unwrap().expect("the first fill is done too");
        });
        for entry in &entries {
            assert!(intact(&root.join(entry.rel), entry), "{}", entry.rel);
        }
        for dir in &dirs {
            let left = std::fs::read_dir(dir).unwrap().flatten();
            let staged: Vec<_> = left
                .map(|found| found.file_name().to_string_lossy().into_owned())
                .filter(|name| crate::exec_file::is_staging_name(name))
                .collect();
            assert!(staged.is_empty(), "{staged:?} left in {dir:?}");
        }
        let ran = std::process::Command::new(root.join("bin/tool")).output();
        assert_eq!(ran.unwrap().stdout, b"the tool\n");
        // What both left is the verified tree: a later fill writes nothing.
        let again = fill(&root, dirs.iter(), &entries, |entry| {
            panic!("{} was written again", entry.rel)
        });
        again.unwrap();
        assert!(root.join(SEAL).exists());
    }

    /// A program the system will not start from the cache directory (a
    /// folder mounted noexec gives "permission denied") runs from the
    /// temporary directory, unpacked there through the same checks. Any other
    /// failure to start, and a program that is already there, get no second
    /// place.
    #[test]
    fn a_program_refused_in_the_cache_is_unpacked_into_the_temporary_directory() {
        let home = tempfile::tempdir().unwrap();
        let files = Files::new();
        let entries = files.entries();
        let tree = tree_of(&entries);
        let read = |entry: &Entry| {
            let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
            Ok(file.expect("an entry of the tree").1.clone())
        };
        let cached = unpack(Some(home.path()), &tree, read)
            .unwrap()
            .join("bin/tool");
        // The mode stands in for the mount: the system refuses the same way.
        std::fs::set_permissions(&cached, std::fs::Permissions::from_mode(0o600)).unwrap();
        let refused = std::process::Command::new(&cached).output().unwrap_err();
        assert_eq!(refused.kind(), std::io::ErrorKind::PermissionDenied);

        let slot = empty_slot();
        let not_found = std::io::ErrorKind::NotFound;
        assert_eq!(retry_in(&tree, read, &cached, not_found, &slot), None);
        assert!(slot.lock().unwrap().dir.is_none(), "nothing was made");

        let root = retry_in(&tree, read, &cached, refused.kind(), &slot).unwrap();
        assert!(in_slot(&slot, &root) && !root.starts_with(home.path()));
        assert_eq!(mode(&root.join("bin/tool")), 0o700);
        let ran = std::process::Command::new(root.join("bin/tool")).output();
        assert_eq!(ran.unwrap().stdout, b"the tool\n");
        assert_eq!(slot.lock().unwrap().said.len(), 1, "one line says so");

        // Refused there as well: there is no third place.
        let there = root.join("bin/tool");
        assert_eq!(retry_in(&tree, read, &there, refused.kind(), &slot), None);
        remove_slot(&slot);
        assert!(!root.exists());
    }

    /// The line of a tool that cannot be unpacked anywhere names what failed,
    /// its cause, what there is to do, and what runs in its place.
    #[test]
    fn the_line_of_a_tool_that_cannot_be_unpacked_carries_cause_and_steps() {
        let entries = [];
        let tree = tree_of(&entries);
        let full = || std::io::Error::other("no space left on device");
        let not_filled = || Refused::NotFilled("/cache/tool".into(), full().into()).error(&tree);
        let unsafe_dir =
            || Refused::Unsafe("/cache/dcl-scene-cli".into(), Unsafe::NotADirectory).error(&tree);

        let (bin, line) = stand_in_for(&tree, "tool", "tools off", &not_filled(), None);
        assert_eq!(bin, None);
        for part in [
            "tools off",
            tree.what,
            "/cache/tool",
            "no space left on device",
            "PATH has no tool",
            tree.without,
        ] {
            assert!(line.contains(part), "{part:?} is not in {line:?}");
        }
        assert_eq!(line.matches(tree.without).count(), 1, "{line}");
        assert_eq!(line.lines().count(), 1);

        let on_path = PathBuf::from("/usr/bin/tool");
        let found = Some(on_path.clone());
        let (bin, line) = stand_in_for(&tree, "tool", "tools off", &unsafe_dir(), found);
        assert_eq!(bin.as_ref(), Some(&on_path));
        let first_step = crate::ux::first_step(&unsafe_dir()).unwrap();
        for part in [
            "/cache/dcl-scene-cli",
            "/usr/bin/tool",
            first_step.as_str(),
            tree.without,
        ] {
            assert!(line.contains(part), "{part:?} is not in {line:?}");
        }
        assert!(!line.contains("tools off"), "{line}");
        assert_eq!(line.lines().count(), 1);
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

    /// The cache directory itself: one that other users can write is not
    /// used, since they could move the tree aside and put theirs in its
    /// place; the tree then goes to the temporary directory. A sticky one,
    /// as the shared temp directory is, will do: there only the owner of an
    /// entry renames it.
    #[test]
    fn a_cache_directory_others_can_write_is_not_used_unless_it_is_sticky() {
        let files = Files::new();
        let entries = files.entries();
        let tree = tree_of(&entries);
        let unpack_below_or_temporary = |mode: u32| {
            let slot = empty_slot();
            let home = tempfile::tempdir().unwrap();
            std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(mode)).unwrap();
            let mut read = |entry: &Entry| {
                let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
                Ok(file.expect("an entry of the tree").1.clone())
            };
            let root = unpack_or_temporary(Some(home.path()), &tree, &mut read, &slot).unwrap();
            let below_home = root.starts_with(home.path());
            assert_ne!(
                below_home,
                in_slot(&slot, &root),
                "{mode:o}: one or the other"
            );
            remove_slot(&slot);
            below_home
        };
        for mode in [0o700, 0o755, 0o1777, 0o1775] {
            assert!(unpack_below_or_temporary(mode), "{mode:o} is used");
        }
        for mode in [0o777, 0o775, 0o757] {
            assert!(!unpack_below_or_temporary(mode), "{mode:o} is not used");
        }
        // A cache directory that is not there and cannot be made is not this
        // check's: the directory that could not be made below it is named.
        assert!(checked_home(Path::new("/nonexistent/home/.cache")).is_ok());
        let home = tempfile::tempdir().unwrap();
        std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o777)).unwrap();
        let refused = files.unpack(home.path()).unwrap_err();
        let rendered = crate::ux::render(&refused, false, false);
        let said = format!("{} can be written by other users", home.path().display());
        assert!(rendered.contains(&said), "{rendered}");
    }

    /// A program is looked at once more just before it starts: a directory
    /// of its path that others can write by then, or a link where its file
    /// was, and it is not started. A program this process did not unpack is
    /// not looked at.
    #[test]
    fn a_program_is_looked_at_again_before_it_starts() {
        let files = Files::new();
        let home = tempfile::tempdir().unwrap();
        let (root, _) = files.unpack(home.path()).unwrap();
        let bin = root.join("bin/tool");
        still_private(&bin).unwrap();
        still_private(Path::new("/usr/bin/env")).unwrap();

        for dir in [root.join("bin"), root.clone(), home.path().join(APP)] {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();
            let changed = still_private(&bin).unwrap_err().to_string();
            let said = format!("{} can be written by other users", dir.display());
            assert!(changed.starts_with(&said), "{changed}");
            assert!(changed.contains("after it was unpacked"), "{changed}");
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            still_private(&bin).unwrap();
        }
        // The cache directory itself, made writable for all since.
        std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o777)).unwrap();
        let changed = still_private(&bin).unwrap_err();
        assert_ne!(
            changed.kind(),
            std::io::ErrorKind::PermissionDenied,
            "not the kind a noexec mount gives: it is not tried again elsewhere"
        );
        std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

        std::fs::remove_file(&bin).unwrap();
        let gone = still_private(&bin).unwrap_err().to_string();
        assert!(gone.contains("is no longer there"), "{gone}");
        std::os::unix::fs::symlink("/usr/bin/env", &bin).unwrap();
        let linked = still_private(&bin).unwrap_err().to_string();
        assert!(linked.contains("is not a plain file"), "{linked}");
    }

    /// The start of a kept program is where it is looked at again: one whose
    /// path others can write since its unpack is not started, there or from
    /// another place; put right again, it starts.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_program_that_changed_since_its_unpack_is_not_started() {
        use crate::children::{Kept, start};
        let files = Files::new();
        let home = tempfile::tempdir().unwrap();
        let (root, _) = files.unpack(home.path()).unwrap();
        let bin = root.join("bin/tool");
        // A kind of this test's own, for as long as the test binary runs.
        let kept: &'static Kept = Box::leak(Box::new(Kept::many()));
        // The program's one line lands in a file: that it ran can be seen.
        let ran = home.path().join("ran");
        let command = |bin: &Path| {
            let mut command = tokio::process::Command::new("sh");
            let run = format!("'{}' > '{}'", bin.display(), ran.display());
            command.arg("-c").arg(run);
            command
        };
        fn never(bin: &Path, _: std::io::ErrorKind) -> Option<PathBuf> {
            panic!("{} was looked for elsewhere", bin.display())
        }

        let folder = root.join("bin");
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o777)).unwrap();
        let (tried, started) = start(kept, false, bin.clone(), &command, Some(never)).await;
        assert_eq!(tried, bin);
        let refused = started.expect_err("it was started").to_string();
        let said = format!("{} can be written by other users", folder.display());
        assert!(refused.starts_with(&said), "{refused}");
        assert!(!ran.exists(), "the program ran");

        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
        let (_, started) = start(kept, false, bin.clone(), &command, Some(never)).await;
        let mut ended = started.expect("it starts").ended;
        let wait = ended.wait_for(|end| end.is_some());
        let end = tokio::time::timeout(Duration::from_secs(60), wait).await;
        assert!(end.is_ok_and(|end| end.is_ok()), "the program did not end");
        assert_eq!(std::fs::read_to_string(&ran).unwrap(), "the tool\n");
    }

    /// The temporary directory is removed only once no unpack is under way,
    /// and none is unpacked there afterwards: a command that returns its
    /// error while a tree is still being unpacked on another thread leaves
    /// neither a half-filled directory nor a new one.
    #[test]
    fn the_temporary_directory_goes_after_an_unpack_in_flight_and_none_is_made_again() {
        let files = Files::new();
        let entries = files.entries();
        let tree = tree_of(&entries);
        let slot = empty_slot();
        let (reading, in_flight) = std::sync::mpsc::channel::<PathBuf>();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let (removing, removed) = std::sync::mpsc::channel::<()>();
        // The threads borrow the tree and the slot, and own their channel ends.
        let (files, tree, slot) = (&files, &tree, &slot);
        let root = std::thread::scope(|scope| {
            let unpacking = scope.spawn(move || {
                let mut first = true;
                let mut read = |entry: &Entry| {
                    // The first file is asked for with the directory made:
                    // the unpack stays there until it is released.
                    if std::mem::take(&mut first) {
                        let made = slot
                            .lock()
                            .unwrap()
                            .dir
                            .as_ref()
                            .unwrap()
                            .path()
                            .to_path_buf();
                        reading.send(made).unwrap();
                        released.recv().unwrap();
                    }
                    let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
                    Ok(file.expect("an entry of the tree").1.clone())
                };
                unpack_temporary(tree, &mut read, slot, "the cache directory is unusable")
            });
            let temporary = in_flight.recv().unwrap();
            assert!(temporary.is_dir());
            scope.spawn(move || {
                remove_slot(slot);
                removing.send(()).unwrap();
            });
            // What is seen while a file is still being read is kept, and the
            // unpack is released before anything is asserted: a thread left
            // waiting would hold the test, and the unpack lock, for ever.
            let early = removed.recv_timeout(std::time::Duration::from_millis(300));
            let whole = temporary.is_dir();
            release.send(()).unwrap();
            let root = unpacking.join().unwrap();
            if early.is_err() {
                removed.recv().unwrap();
            }
            // The removal waits for the unpack: it had not returned, and the
            // directory was whole.
            assert!(early.is_err(), "the directory was removed under an unpack");
            assert!(whole, "the directory was gone under an unpack");
            assert!(!temporary.exists(), "{} is left", temporary.display());
            root
        });
        assert!(root.is_some_and(|root| !root.exists()));
        // The process is ending: nothing is unpacked into a temporary
        // directory any more, and no directory is made.
        let mut read = |_: &Entry| -> Result<Vec<u8>> { panic!("read after the removal") };
        assert_eq!(unpack_temporary(tree, &mut read, slot, "late"), None);
        assert!(slot.lock().unwrap().dir.is_none());
    }
}
