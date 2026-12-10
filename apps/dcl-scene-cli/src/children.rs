//! The programs a preview starts and has to stop before it ends, on every
//! system, by every way out.
//!
//! `kill_on_drop` fires on a clean drop only: a child that nothing stops
//! outlives the preview and keeps the file it runs from, so the temporary
//! folder it was unpacked into ([`crate::private_cache::remove_temporary`])
//! cannot be removed where a running program's file cannot. So each child is
//! kept here from the moment it is started: the asset-bundle sidecar, the
//! livekit-server and the embedded compiler ([`SIDECAR`], [`LIVEKIT`],
//! [`COMPILERS`]). Every way out of the process calls [`stop_all`] before it
//! removes that folder: the end of `main` after any result, an error one
//! included, and the exit on a signal ([`crate::shutdown::exit_now`]).
//!
//! One record holds a child: a task of the runtime owns it and awaits its
//! end, and what is kept is its id and the way to ask that task for a kill.
//! On Unix a child that leads a process group of its own is stopped through
//! the group, with what it started; elsewhere, and for a child without a
//! group, the child itself is killed. A child whose id the system gives to
//! another process is not signalled: the record is cleared when the wait
//! returns.

use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, watch};

/// Resolves once a kept child has ended: its exit status, when the system
/// gives one.
pub(crate) type Ended = watch::Receiver<Option<Option<ExitStatus>>>;

/// The children of one kind, kept until they are stopped or have ended.
pub(crate) struct Kept {
    running: Mutex<Vec<Running>>,
    /// Several may run at once; with false, keeping one stops the one before.
    many: bool,
    /// The process is ending: a child kept from now on is killed at once.
    closed: AtomicBool,
}

struct Running {
    id: u32,
    /// It leads a process group of its own (Unix).
    group: bool,
    kill: mpsc::UnboundedSender<()>,
    ended: Ended,
}

/// A child that was started and is kept: what it prints, when the command
/// asked for pipes, and its end.
#[derive(Debug)]
pub(crate) struct Started {
    pub stdout: Option<tokio::process::ChildStdout>,
    pub stderr: Option<tokio::process::ChildStderr>,
    pub ended: Ended,
    /// Signals the owning task to kill this child early (e.g. when a
    /// cancellable task like a type check is aborted).
    pub(crate) kill: mpsc::UnboundedSender<()>,
}

/// The asset-bundle sidecar of a preview.
pub(crate) static SIDECAR: Kept = Kept::one();
/// The livekit-server of a preview.
pub(crate) static LIVEKIT: Kept = Kept::one();
/// The embedded compiler: a build and the check beside a watch can each run one.
pub(crate) static COMPILERS: Kept = Kept::many();

/// Serializes concurrent [`stop_all`] calls (e.g. `main` and the signal
/// shutdown thread) so neither returns to remove temporary files before the
/// first finishes waiting for kept children to exit.
static STOPPING: Mutex<()> = Mutex::new(());

/// Stops every child this process keeps, and keeps none from now on: what
/// follows removes the folder they may run from, and ends the process.
pub fn stop_all() {
    let _guard = STOPPING.lock().unwrap_or_else(|e| e.into_inner());
    for kept in [&SIDECAR, &LIVEKIT, &COMPILERS] {
        kept.close();
    }
}

/// How long [`Kept::stop`] waits for the system to say a child is gone.
const GONE_WITHIN: Duration = Duration::from_secs(1);

/// How long a process group gets to leave on SIGTERM before SIGKILL.
pub const KILL_GRACE: Duration = Duration::from_secs(1);

impl Kept {
    pub(crate) const fn one() -> Self {
        Kept {
            running: Mutex::new(Vec::new()),
            many: false,
            closed: AtomicBool::new(false),
        }
    }

    pub(crate) const fn many() -> Self {
        Kept {
            running: Mutex::new(Vec::new()),
            many: true,
            closed: AtomicBool::new(false),
        }
    }

    fn running(&self) -> std::sync::MutexGuard<'_, Vec<Running>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts `command` and keeps the child in one step: a way out of the
    /// process that begins meanwhile ([`stop_all`]) either finds the child
    /// kept and stops it, or was first, and then nothing is started. `group`
    /// says that the child leads a process group of its own. A task of the
    /// runtime owns the child and awaits its end. Of a kind that runs one at
    /// a time, the one kept before is stopped first.
    pub(crate) fn start(
        &self,
        command: &mut tokio::process::Command,
        group: bool,
    ) -> std::io::Result<Started> {
        if !self.many {
            self.stop();
        }
        let (kill, mut asked) = mpsc::unbounded_channel();
        let (tell, ended) = watch::channel(None);
        let mut child = {
            // Held over the start: closing takes it too.
            let mut running = self.running();
            if self.closed.load(Ordering::SeqCst) {
                return Err(std::io::Error::other(
                    "the process is ending: no program is started",
                ));
            }
            let child = command.spawn()?;
            running.retain(|other| other.ended.borrow().is_none());
            if let Some(id) = child.id() {
                running.push(Running {
                    id,
                    group,
                    kill: kill.clone(),
                    ended: ended.clone(),
                });
            }
            child
        };
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        tokio::spawn(async move {
            let status = tokio::select! {
                status = child.wait() => status.ok(),
                Some(()) = asked.recv() => {
                    let _ = child.start_kill();
                    child.wait().await.ok()
                }
            };
            let _ = tell.send(Some(status));
        });
        Ok(Started {
            stdout,
            stderr,
            ended,
            kill,
        })
    }

    /// Kills what is kept without waiting for it to be gone: for where a wait
    /// has no place, as a drop.
    pub(crate) fn kill(&self) {
        for child in self.running().drain(..) {
            let _ = child.kill.send(());
        }
    }

    /// Stops what is kept, with what a group leader started, and waits a
    /// moment for the system to say it is gone: what follows may remove the
    /// file it ran from.
    pub(crate) fn stop(&self) {
        let taken: Vec<Running> = self.running().drain(..).collect();
        for child in &taken {
            if child.ended.borrow().is_some() {
                continue;
            }
            signal(child);
        }
        let deadline = Instant::now() + GONE_WITHIN;
        while taken.iter().any(|child| child.ended.borrow().is_none()) && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Async counterpart of [`Self::stop`]: offloads the blocking wait so
    /// tokio worker threads stay free to reap the child and deliver kills.
    pub(crate) async fn stop_async(&'static self) {
        let _ = tokio::task::spawn_blocking(move || self.stop()).await;
    }

    /// [`Self::stop`], and nothing is started from now on.
    fn close(&self) {
        // Under the lock a start holds: none is half way when this returns.
        let running = self.running();
        self.closed.store(true, Ordering::SeqCst);
        drop(running);
        self.stop();
    }
}

/// Ends `child` now: its group where it leads one, else the child, by its
/// id where the system has signals and through the task that owns it too.
fn signal(child: &Running) {
    #[cfg(unix)]
    if let Some(pid) = crate::casts::pid_i32(child.id) {
        match child.group {
            true => kill_process_group(pid),
            false => kill_process(pid),
        }
    }
    let _ = child.kill.send(());
}

#[cfg(unix)]
#[allow(unsafe_code, reason = "signals a process through libc")]
fn kill_process(pid: i32) {
    if pid > 0 {
        // SAFETY: kill(2) takes plain integers and reads no memory of ours.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
}

#[cfg(unix)]
#[allow(unsafe_code, reason = "signals a process group through libc")]
pub(crate) fn kill_process_group(pgid: i32) {
    if pgid <= 0 {
        return;
    }
    // SAFETY: kill(2) takes plain integers and reads no memory of ours.
    unsafe { libc::kill(-pgid, libc::SIGTERM) };
    let deadline = Instant::now() + KILL_GRACE;
    while Instant::now() < deadline {
        // SAFETY: kill(2) takes plain integers and reads no memory of ours.
        if unsafe { libc::kill(-pgid, 0) } != 0 {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    // SAFETY: kill(2) takes plain integers and reads no memory of ours.
    unsafe { libc::kill(-pgid, libc::SIGKILL) };
}

/// Another place for a program the system refused to start, given the
/// program and the kind of the refusal; None when there is none.
pub(crate) type Elsewhere = fn(&Path, std::io::ErrorKind) -> Option<PathBuf>;

/// Starts `bin` as `command` builds it and keeps it in `kept`
/// ([`Kept::start`]). When the system refuses and `elsewhere` gives another
/// place for the program (an embedded one that was unpacked where programs
/// may not run), it is started once more from there. Gives the path that was
/// started last, and how that went: the first error when there was no second
/// start.
pub(crate) async fn start(
    kept: &'static Kept,
    group: bool,
    bin: PathBuf,
    command: impl Fn(&Path) -> tokio::process::Command,
    elsewhere: Option<Elsewhere>,
) -> (PathBuf, std::io::Result<Started>) {
    // What was checked when the program was unpacked has to hold now: a
    // preview builds the scene in between. One that no longer does is not
    // started, and not looked for elsewhere.
    if let Err(changed) = crate::private_cache::still_private(&bin) {
        return (bin, Err(changed));
    }
    if !kept.many {
        kept.stop_async().await;
    }
    let refused = match kept.start(&mut command(&bin), group) {
        Ok(started) => return (bin, Ok(started)),
        Err(refused) => refused,
    };
    let Some(elsewhere) = elsewhere else {
        return (bin, Err(refused));
    };
    // It may unpack the program: off the threads that serve.
    let (first, kind) = (bin.clone(), refused.kind());
    let again = tokio::task::spawn_blocking(move || elsewhere(&first, kind)).await;
    match again.ok().flatten() {
        Some(again) => {
            let started = kept.start(&mut command(&again), group);
            (again, started)
        }
        None => (bin, Err(refused)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A program that runs for a while, on any system.
    fn sleeper() -> tokio::process::Command {
        let (program, args): (&str, &[&str]) = match cfg!(windows) {
            true => ("ping", &["-n", "60", "127.0.0.1"]),
            false => ("sleep", &["60"]),
        };
        let mut command = tokio::process::Command::new(program);
        command.args(args).stdout(std::process::Stdio::null());
        command
    }

    /// Whether the process `id` is there and running (not a zombie).
    #[cfg(target_os = "linux")]
    fn runs(id: u32) -> bool {
        let stat = std::fs::read_to_string(format!("/proc/{id}/stat")).unwrap_or_default();
        !stat.is_empty() && !stat.contains(") Z ")
    }

    /// Whether the process `id` is there and running (not a zombie).
    #[cfg(all(unix, not(target_os = "linux")))]
    fn runs(id: u32) -> bool {
        std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &id.to_string()])
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .is_some_and(|stat| !stat.is_empty() && !stat.starts_with('Z'))
    }

    async fn resolved(ended: &mut Ended) -> Option<ExitStatus> {
        let waited = tokio::time::timeout(Duration::from_secs(20), ended.wait_for(Option::is_some));
        let status = waited
            .await
            .expect("the child's end is told")
            .expect("the task lives");
        status.expect("resolved")
    }

    /// A kept child is killed by `stop` and is gone when `stop` returns; a
    /// second `stop` and one with nothing kept do nothing; its end is told
    /// to whoever awaits it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_kept_child_is_killed_and_gone_when_stop_returns() {
        let kept = Kept::one();
        kept.stop();
        kept.kill();

        let started = kept.start(&mut sleeper(), false);
        let mut ended = started.expect("the sleeper starts").ended;
        let id = kept.running()[0].id;
        assert!(ended.borrow().is_none(), "it still runs");
        let before = Instant::now();
        kept.stop();
        assert!(
            before.elapsed() < GONE_WITHIN,
            "the kill was not waited out"
        );
        #[cfg(unix)]
        assert!(!runs(id), "process {id} outlived stop");
        let _ = id;
        let status = resolved(&mut ended).await;
        assert!(status.is_some_and(|status| !status.success()), "{status:?}");
        kept.stop();
        assert!(
            kept.running().is_empty(),
            "a stopped child is no longer kept"
        );
    }

    /// The end of a child that nothing stops is awaited, not looked for: its
    /// status arrives, and keeping another stops the one before it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_child_that_ends_by_itself_tells_its_status() {
        let kept = Kept::one();
        let (program, args): (&str, &[&str]) = match cfg!(windows) {
            true => ("cmd", &["/C", "exit 3"]),
            false => ("sh", &["-c", "exit 3"]),
        };
        let mut quick = tokio::process::Command::new(program);
        quick.args(args);
        let mut ended = kept.start(&mut quick, false).expect("it starts").ended;
        let status = resolved(&mut ended).await.expect("a status");
        assert_eq!(status.code(), Some(3));

        let first = kept.start(&mut sleeper(), false);
        let mut first_ended = first.expect("it starts").ended;
        let first_id = kept.running()[0].id;
        let second = kept.start(&mut sleeper(), false);
        let second_ended = second.expect("it starts").ended;
        resolved(&mut first_ended).await;
        #[cfg(unix)]
        assert!(!runs(first_id), "the one kept before was stopped");
        let _ = first_id;
        assert!(second_ended.borrow().is_none(), "the second one runs");
        kept.stop();
    }

    /// A kill that does not wait: the child is no longer kept at once, and
    /// is gone soon after.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_kill_does_not_wait_and_the_child_goes() {
        let kept = Kept::one();
        let started = kept.start(&mut sleeper(), false);
        let mut ended = started.expect("it starts").ended;
        kept.kill();
        assert!(kept.running().is_empty());
        resolved(&mut ended).await;
    }

    /// Several of a kind run at once, and one `stop` ends them all. Once the
    /// process is ending nothing is started: a task that reaches its start
    /// after the way out has begun leaves no program behind.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn children_of_a_kind_are_all_stopped_and_none_is_kept_once_closed() {
        let kept = Kept::many();
        let mut ends = Vec::new();
        let mut ids = Vec::new();
        for _ in 0..2 {
            let started = kept.start(&mut sleeper(), false);
            ends.push(started.expect("it starts").ended);
            ids.push(kept.running().last().expect("kept").id);
        }
        assert!(
            ends.iter().all(|ended| ended.borrow().is_none()),
            "both run"
        );
        kept.close();
        for (mut ended, id) in ends.into_iter().zip(ids) {
            resolved(&mut ended).await;
            #[cfg(unix)]
            assert!(!runs(id), "process {id} outlived the close");
            let _ = id;
        }

        // Nothing is started once closed: no program runs that no one stops.
        let late = kept.start(&mut sleeper(), false);
        assert!(late.is_err(), "a program was started after the close");
        assert!(kept.running().is_empty());
    }

    /// A child that leads a group of its own is stopped with what it started.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_group_leader_is_stopped_with_what_it_started() {
        let kept = Kept::one();
        let mut leader = tokio::process::Command::new("sh");
        leader
            .args(["-c", "sleep 60 & echo $!; wait"])
            .process_group(0)
            .stdout(std::process::Stdio::piped());
        let started = kept.start(&mut leader, true).expect("the leader starts");
        let mut ended = started.ended;
        let mut out = tokio::io::BufReader::new(started.stdout.expect("piped"));
        let mut line = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut out, &mut line)
            .await
            .expect("the leader names what it started");
        let started: u32 = line.trim().parse().expect("a pid");
        assert!(runs(started), "what it started runs");
        kept.stop();
        resolved(&mut ended).await;
        for _ in 0..200 {
            if !runs(started) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            !runs(started),
            "process {started} of the group outlived stop"
        );
    }

    /// A program the system refuses to start is started once more from the
    /// place `elsewhere` gives; with no such place, or none asked for, the
    /// first error stands; a program that starts is not looked for elsewhere.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_program_is_started_once_more_from_elsewhere() {
        use std::os::unix::fs::PermissionsExt;
        // A kind of this test's own, for as long as the test binary runs.
        let kept: &'static Kept = Box::leak(Box::new(Kept::many()));
        let dir = tempfile::tempdir().unwrap();
        let (denied, runs) = (dir.path().join("denied"), dir.path().join("runs"));
        for (path, mode) in [(&denied, 0o600), (&runs, 0o700)] {
            let staged =
                crate::exec_file::write_private_beside(dir.path(), "tool", b"#!/bin/sh\n", true);
            staged.unwrap().persist(path).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        let command = |bin: &Path| tokio::process::Command::new(bin);
        fn beside(bin: &Path, kind: std::io::ErrorKind) -> Option<PathBuf> {
            (kind == std::io::ErrorKind::PermissionDenied).then(|| bin.with_file_name("runs"))
        }
        fn nowhere(_: &Path, _: std::io::ErrorKind) -> Option<PathBuf> {
            None
        }
        fn never(bin: &Path, _: std::io::ErrorKind) -> Option<PathBuf> {
            panic!("{} started: nothing to look for elsewhere", bin.display())
        }

        let (bin, started) = start(kept, false, denied.clone(), command, Some(beside)).await;
        assert_eq!(bin, runs);
        let status = resolved(&mut started.unwrap().ended).await;
        assert!(status.is_some_and(|status| status.success()), "{status:?}");

        let (bin, started) = start(kept, false, denied.clone(), command, Some(nowhere)).await;
        assert_eq!(bin, denied);
        let refused = started.unwrap_err().kind();
        assert_eq!(refused, std::io::ErrorKind::PermissionDenied);
        let (bin, started) = start(kept, false, denied.clone(), command, None).await;
        assert_eq!((bin, started.is_err()), (denied.clone(), true));

        let (bin, started) = start(kept, false, runs.clone(), command, Some(never)).await;
        assert_eq!(bin, runs);
        let status = resolved(&mut started.unwrap().ended).await;
        assert!(status.is_some_and(|status| status.success()), "{status:?}");
        let missing = dir.path().join("missing");
        let (bin, started) = start(kept, false, missing.clone(), command, Some(beside)).await;
        assert_eq!(bin, missing, "a program that is not there is not refused");
        assert_eq!(started.unwrap_err().kind(), std::io::ErrorKind::NotFound);
    }

    /// Signalling a single `Started::kill` stops only that child while leaving
    /// siblings in a `Kept::many()` group running.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn killing_a_started_child_ends_only_that_child() {
        let kept = Kept::many();
        let mut first = kept.start(&mut sleeper(), false).unwrap();
        let mut second = kept.start(&mut sleeper(), false).unwrap();
        let _ = first.kill.send(());
        let status = resolved(&mut first.ended).await;
        assert!(status.is_some());
        assert!(
            second.ended.borrow().is_none(),
            "sibling child must stay running"
        );
        kept.stop();
        let status = resolved(&mut second.ended).await;
        assert!(status.is_some());
    }
}
