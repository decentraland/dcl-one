//! Writing a file this process is about to execute.
//!
//! Linux refuses to exec a file that is open for writing anywhere (ETXTBSY),
//! and a descriptor one thread has open for writing is also open in every
//! child another thread forks meanwhile, until that child execs: fork copies
//! the whole descriptor table, and close-on-exec only acts at the exec. `start`
//! spawns node, esbuild and the sidecars from other threads while it unpacks
//! the embedded servers, so a plain write can leave the server it just unpacked
//! unrunnable for as long as some unrelated child sits between fork and exec.
//! Renaming or linking does not help: what is busy is the inode, under any name.
//!
//! So the file is written on a thread with a descriptor table of its own: no
//! fork elsewhere in the process copies the descriptor, and it is closed before
//! the thread ends. [`private_descriptor_table`] is the same shelter for any
//! descriptor whose closing must take effect when it is closed, such as a lock.

use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

/// A new file in `dir` holding `bytes`, for the caller to rename into place
/// under `name`: it is made by this call alone, under a name nobody can tell
/// in advance, so nothing that is there, a symbolic link included, is ever
/// written through. Only the owner can read, write or run it, whatever the
/// umask, and it is removed when the path it is given back as is dropped. Its
/// write descriptor is never in the table other threads fork from.
pub fn write_private_beside(
    dir: &Path,
    name: &str,
    bytes: &[u8],
    executable: bool,
) -> io::Result<tempfile::TempPath> {
    on_writer_thread(|| {
        let mut staged = tempfile::Builder::new()
            .prefix(&format!(".{name}."))
            .rand_bytes(STAGING_RANDOM)
            .suffix(".tmp")
            .tempfile_in(dir)?;
        staged.write_all(bytes)?;
        set_mode(staged.as_file(), private_mode(executable))?;
        Ok(staged.into_temp_path())
    })
}

/// How many random letters and digits a staging name has.
const STAGING_RANDOM: usize = 6;

/// `name` is one [`write_private_beside`] stages a file under:
/// `.<file>.<random>.tmp`.
pub(crate) fn is_staging_name(name: &str) -> bool {
    let inner = name
        .strip_prefix('.')
        .and_then(|rest| rest.strip_suffix(".tmp"));
    inner
        .and_then(|inner| inner.rsplit_once('.'))
        .is_some_and(|(file, random)| {
            !file.is_empty()
                && random.len() == STAGING_RANDOM
                && random.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

/// The first file called `name` (`name.exe` on Windows) in a folder of PATH.
pub(crate) fn on_path(name: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    let names: &[String] = &if cfg!(windows) {
        vec![format!("{name}.exe"), name.to_string()]
    } else {
        vec![name.to_string()]
    };
    std::env::split_paths(&path).find_map(|dir| {
        names
            .iter()
            .map(|n| dir.join(n))
            .find(|candidate| candidate.is_file())
    })
}

/// Where a program that a preview runs is from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// The environment variable of this name gives its path.
    Named(&'static str),
    /// This binary carries it.
    Embedded,
    /// It is the first of its name on PATH.
    OnPath,
}

impl Source {
    /// The variable's name, "embedded" or "PATH".
    pub fn label(self) -> &'static str {
        match self {
            Source::Named(variable) => variable,
            Source::Embedded => "embedded",
            Source::OnPath => "PATH",
        }
    }
}

/// A program to run, and where it is from.
pub type Tool = (std::path::PathBuf, Source);

/// The program a preview runs: the one the variable names (`named` is its
/// value; a blank one is no name), else the embedded one, else the one
/// `on_path` finds. The embedded one is unpacked only when it is the one to
/// run, and an unpack that fails is the error. With none at all, `none` is
/// called: the tool's line about going without.
pub(crate) fn pick(
    variable: &'static str,
    named: Option<String>,
    embedded: impl FnOnce() -> anyhow::Result<Option<std::path::PathBuf>>,
    on_path: impl FnOnce() -> Option<std::path::PathBuf>,
    none: impl FnOnce(),
) -> anyhow::Result<Option<Tool>> {
    let named = named.map(|value| value.trim().to_string());
    if let Some(named) = named.filter(|value| !value.is_empty()) {
        return Ok(Some((named.into(), Source::Named(variable))));
    }
    if let Some(embedded) = embedded()? {
        return Ok(Some((embedded, Source::Embedded)));
    }
    let found = on_path();
    if found.is_none() {
        none();
    }
    Ok(found.map(|path| (path, Source::OnPath)))
}

/// The mode [`write_private_beside`] leaves a file with.
pub(crate) const fn private_mode(executable: bool) -> u32 {
    if executable { 0o700 } else { 0o600 }
}

/// Runs `write` on a thread whose descriptor table is its own: what it opens
/// is closed by the time this returns.
fn on_writer_thread<T: Send>(write: impl FnOnce() -> io::Result<T> + Send) -> io::Result<T> {
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("exec-file-writer".into())
            .spawn_scoped(scope, || {
                private_descriptor_table();
                write()
            })?
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

/// Gives the calling thread a descriptor table of its own holding only stdio:
/// what it opens from then on is never copied into a child another thread
/// forks, and it holds nothing else the process has open.
#[cfg(target_os = "linux")]
#[allow(unsafe_code, reason = "close_range and unshare have no std wrapper")]
pub(crate) fn private_descriptor_table() {
    // close_range(3, ~0, CLOSE_RANGE_UNSHARE), Linux 5.9.
    // SAFETY: plain syscalls on the calling thread's own descriptor table.
    let unshared = unsafe {
        libc::syscall(
            libc::SYS_close_range,
            3 as libc::c_long,
            libc::c_uint::MAX as libc::c_long,
            libc::CLOSE_RANGE_UNSHARE as libc::c_long,
        )
    } == 0;
    if unshared {
        return;
    }
    // Older kernels: a private copy of the whole table, its copies of the
    // process's other descriptors closed here. If even the copy is refused,
    // the caller goes ahead on the shared table.
    // SAFETY: as above.
    if unsafe { libc::unshare(libc::CLONE_FILES) } != 0 {
        return;
    }
    let copies: Vec<libc::c_int> = std::fs::read_dir("/proc/thread-self/fd")
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
        .filter(|fd| *fd > 2)
        .collect();
    for fd in copies {
        // SAFETY: this thread's own copies; the listing's descriptor is
        // already closed, so closing it again only fails.
        unsafe { libc::close(fd) };
    }
}

/// Elsewhere exec does not refuse a file that is open for writing, and a
/// descriptor's closing is left to its closing.
#[cfg(not(target_os = "linux"))]
pub(crate) fn private_descriptor_table() {}

#[cfg(unix)]
fn set_mode(file: &File, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(std::fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_mode(_file: &File, _mode: u32) -> io::Result<()> {
    Ok(())
}

/// A forked child that has not exec'd yet, parked on a pipe: it holds a copy
/// of the descriptor table it was forked with until it is let go (dropped).
#[cfg(all(test, target_os = "linux"))]
pub(crate) struct Parked {
    pid: libc::pid_t,
    release: libc::c_int,
}

#[cfg(all(test, target_os = "linux"))]
#[allow(unsafe_code, reason = "forks a child parked on a pipe")]
impl Parked {
    pub(crate) fn fork() -> Self {
        let mut pipe = [0; 2];
        // SAFETY: a fresh array for the two descriptors.
        let piped = unsafe { libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC) };
        assert_eq!(piped, 0);
        // SAFETY: the child calls only async-signal-safe functions.
        let pid = unsafe { libc::fork() };
        if pid == 0 {
            // Its own copy of the write end goes, so the parent closing its
            // copy (or dying) is an end of file here.
            // SAFETY: the forked child makes only async-signal-safe calls on its own descriptors.
            unsafe {
                libc::close(pipe[1]);
                let mut byte = 0u8;
                libc::read(pipe[0], (&raw mut byte).cast(), 1);
                libc::_exit(0);
            }
        }
        assert!(pid > 0, "fork: {}", io::Error::last_os_error());
        // SAFETY: the parent's read end, unused here.
        unsafe { libc::close(pipe[0]) };
        Parked {
            pid,
            release: pipe[1],
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
#[allow(unsafe_code, reason = "releases and reaps the parked child")]
impl Drop for Parked {
    fn drop(&mut self) {
        // SAFETY: the parent's write end and the child it forked.
        unsafe {
            libc::close(self.release);
            libc::waitpid(self.pid, std::ptr::null_mut(), 0);
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// The race `start` lost now and then, made certain: another thread forks
    /// while the file is open for writing, and its child sits between fork and
    /// exec until the file has been written, closed and executed.
    #[test]
    fn a_fork_on_another_thread_mid_write_leaves_the_file_runnable() {
        let dir =
            std::env::temp_dir().join(format!("dcl-scene-cli-exec-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("runs.sh");
        let (open_tx, open_rx) = mpsc::channel::<()>();
        let (forked_tx, forked_rx) = mpsc::channel::<()>();
        let writer = std::thread::spawn({
            let script = script.clone();
            move || {
                on_writer_thread(move || {
                    let mut file = File::create(&script)?;
                    file.write_all(b"#!/bin/sh\nexit 0\n")?;
                    set_mode(&file, 0o755)?;
                    open_tx.send(()).unwrap();
                    forked_rx.recv().unwrap();
                    Ok(())
                })
            }
        });
        open_rx.recv().unwrap();
        let parked = Parked::fork();
        forked_tx.send(()).unwrap();
        writer.join().unwrap().unwrap();

        let ran = std::process::Command::new(&script).status();
        drop(parked);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            ran.as_ref().is_ok_and(|status| status.success()),
            "the file was written and closed, yet running it gave {ran:?}"
        );
    }

    /// A private file is a new one beside the name it is for, owner-only,
    /// whole before it has that name, and gone when it is not kept.
    #[test]
    fn a_private_file_is_made_beside_its_name_and_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let victim = dir.path().join("victim");
        std::fs::write(&victim, "kept").unwrap();
        std::os::unix::fs::symlink(&victim, dir.path().join("run")).unwrap();

        for (name, executable, mode) in [("run", true, 0o700), ("read", false, 0o600)] {
            let staged = write_private_beside(dir.path(), name, b"mine", executable).unwrap();
            let meta = std::fs::symlink_metadata(&staged).unwrap();
            assert!(meta.is_file());
            assert_eq!(meta.permissions().mode() & 0o7777, mode, "{name}");
            assert_eq!(std::fs::read(&staged).unwrap(), b"mine");
            let staged_name = staged.file_name().unwrap().to_string_lossy().into_owned();
            assert!(
                staged_name.starts_with(&format!(".{name}.")) && staged_name.ends_with(".tmp"),
                "{staged_name}"
            );
            // Renamed over a link, it takes the link's place.
            let path = dir.path().join(name);
            staged.persist(&path).unwrap();
            assert!(!path.is_symlink());
            assert_eq!(std::fs::read(&path).unwrap(), b"mine");
        }
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "kept");
        drop(write_private_beside(dir.path(), "dropped", b"x", false).unwrap());
        let left = std::fs::read_dir(dir.path()).unwrap().count();
        assert_eq!(left, 3, "victim, run and read: what is not kept is removed");
    }

    /// The program a preview runs: the one the variable names, else the
    /// embedded one, else the one on PATH. The embedded one stays packed when
    /// another is named, an unpack that fails is the error and not the line
    /// about going without, and that line is called once, when there is none.
    #[test]
    fn a_named_program_wins_then_the_embedded_one_then_path() {
        use std::path::PathBuf;
        let packed = || panic!("a named program leaves the embedded one packed");
        let unasked = || panic!("PATH is not looked at");
        let silent = || panic!("there is a program: nothing to say");
        let named = Some(" /opt/tool/bin ".to_string());
        let picked = pick("TOOL_BIN", named, packed, unasked, silent);
        let (bin, source) = picked.unwrap().unwrap();
        assert_eq!(bin, PathBuf::from("/opt/tool/bin"));
        assert_eq!(source, Source::Named("TOOL_BIN"));
        assert_eq!(source.label(), "TOOL_BIN");

        let embedded = || Ok(Some(PathBuf::from("/cache/tool")));
        for unnamed in [Some("   ".to_string()), Some(String::new()), None] {
            let picked = pick("TOOL_BIN", unnamed, embedded, unasked, silent);
            let (bin, source) = picked.unwrap().unwrap();
            assert_eq!(bin, PathBuf::from("/cache/tool"), "a blank name is no name");
            assert_eq!(source, Source::Embedded);
            assert_eq!(source.label(), "embedded");
        }

        let on_path = || Some(PathBuf::from("/usr/bin/tool"));
        let picked = pick("TOOL_BIN", None, || Ok(None), on_path, silent);
        assert_eq!(
            picked.unwrap(),
            Some((PathBuf::from("/usr/bin/tool"), Source::OnPath))
        );
        assert_eq!(Source::OnPath.label(), "PATH");

        let said = std::cell::Cell::new(0);
        let picked = pick(
            "TOOL_BIN",
            None,
            || Ok(None),
            || None,
            || said.set(said.get() + 1),
        );
        assert_eq!(picked.unwrap(), None);
        assert_eq!(said.get(), 1, "the line about going without, once");

        let failed = || Err(anyhow::anyhow!("no space left on device"));
        let picked = pick("TOOL_BIN", None, failed, unasked, silent);
        assert!(picked.is_err());
    }
}
