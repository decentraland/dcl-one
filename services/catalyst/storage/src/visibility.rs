//! Compare immutable published files through the reader mounts supplied by the operator.

use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::{KnownShards, StorageError, resolve_file_path};

const BASE: Duration = Duration::from_secs(5);
const QUEUE: Duration = Duration::from_secs(30);
const DEFAULT_BYTES_PER_SECOND: u64 = 8 * 1024 * 1024;
const GRACE: Duration = Duration::from_millis(750);
pub(super) const WORKERS: usize = 8;
pub(super) const PROBES: usize = 32;
pub(super) const PRESENCE_TIMEOUT: Duration = Duration::from_secs(2);

/// Allow ten milliseconds per additional wave of concurrent opens. A stuck
/// mount still fails the first affected CID after two seconds.
pub(super) fn presence_budget(files: usize) -> Duration {
    let extra = files.div_ceil(PROBES).saturating_sub(1).min(800);
    PRESENCE_TIMEOUT + Duration::from_millis(10 * extra as u64)
}
const CHUNK: usize = 64 * 1024;

pub(super) enum Source {
    Stored,
    Bytes(bytes::Bytes),
    File(PathBuf),
}

pub(super) struct ReadViews {
    roots: Arc<[PathBuf]>,
    workers: Arc<Semaphore>,
    // Metadata rechecks under the GC lock must never queue behind full comparisons.
    probes: Arc<Semaphore>,
    bytes_per_second: u64,
}

impl ReadViews {
    pub(super) fn new(roots: &[PathBuf], rate: Option<NonZeroU64>) -> Option<Self> {
        (!roots.is_empty()).then(|| Self {
            roots: roots
                .iter()
                .map(|path| crate::namespace::view_path(path))
                .collect(),
            workers: Arc::new(Semaphore::new(WORKERS)),
            probes: Arc::new(Semaphore::new(PROBES)),
            bytes_per_second: rate.map_or(DEFAULT_BYTES_PER_SECOND, NonZeroU64::get),
        })
    }

    fn budget(&self, size: u64, source: &Source) -> Duration {
        let copies = self.roots.len() + 1 + usize::from(!matches!(source, Source::Stored));
        let bytes = size.saturating_mul(copies as u64);
        BASE.saturating_add(Duration::from_secs(bytes.div_ceil(self.bytes_per_second)))
    }

    pub(super) async fn verify(
        &self,
        root: &Path,
        hash: &str,
        source: Source,
    ) -> Result<(), StorageError> {
        self.verify_guarded(root, hash, source, None).await
    }

    pub(super) async fn verify_guarded(
        &self,
        root: &Path,
        hash: &str,
        source: Source,
        admission: Option<Arc<OwnedSemaphorePermit>>,
    ) -> Result<(), StorageError> {
        let local = resolve_file_path(root, hash)?;
        let (permit, started) = acquire(&self.workers).await?;
        // Both permits must outlive the request if a mount blocks a syscall.
        let permit = (permit, admission);
        // Bound opening the local file even before its size is known. Keep the
        // same descriptor for comparison so the size and the bytes agree.
        let (permit, mut writer, size) = blocking(started + BASE, move || {
            let (file, size) = open_blob(&local)?;
            Ok((permit, file, size))
        })
        .await?;
        let deadline = started
            .checked_add(self.budget(size, &source))
            .ok_or(StorageError::VisibilityTimeout)?;
        let roots = self.roots.clone();
        let hash = hash.to_owned();
        blocking(deadline, move || {
            let _permit = permit;
            let mut readers: Vec<Box<dyn Read>> = Vec::with_capacity(roots.len() + 1);
            match source {
                Source::Stored => (),
                Source::Bytes(bytes) => readers.push(Box::new(io::Cursor::new(bytes))),
                Source::File(path) => readers.push(Box::new(open_blob(&path)?.0)),
            }
            // A single grace period covers all mounts. Retry only missing paths,
            // before reading any bytes. A different copy fails immediately.
            let until = deadline.into_std().min(Instant::now() + GRACE);
            for root in roots.iter() {
                check_time(deadline.into_std())?;
                let path = resolve_file_path(root, &hash).map_err(io::Error::other)?;
                readers.push(Box::new(open_view(&path, until)?));
            }
            compare(&mut writer, &mut readers, size, deadline.into_std())
        })
        .await
    }

    /// Only reopen and fstat the local and remote files. A true local miss
    /// keeps the usual shard damage checks. A missing peer fails immediately.
    pub(super) async fn present(
        &self,
        known: &KnownShards,
        hash: &str,
    ) -> Result<bool, StorageError> {
        let path = resolve_file_path(known.root(), hash)?;
        let local = path.clone();
        let roots = self.roots.clone();
        let hash = hash.to_owned();
        let deadline = tokio::time::Instant::now() + PRESENCE_TIMEOUT;
        let (permit, _) = acquire(&self.probes).await?;
        let missing = blocking(deadline, move || {
            let _permit = permit;
            let (_writer, size) = match open_blob(&local) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Some(error)),
                result => result?,
            };
            for root in roots.iter() {
                check_time(deadline.into_std())?;
                let path = resolve_file_path(root, &hash).map_err(io::Error::other)?;
                if open_peer(&path)?.1 != size {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "replicated length differs",
                    ));
                }
            }
            Ok(None)
        })
        .await?;
        if let Some(error) = missing {
            crate::classify_absence(known, &path, error).await?;
            return Ok(false);
        }
        known.remember_parent(&path);
        Ok(true)
    }
}

async fn acquire(
    workers: &Arc<Semaphore>,
) -> Result<(OwnedSemaphorePermit, tokio::time::Instant), StorageError> {
    let permit = tokio::time::timeout(QUEUE, workers.clone().acquire_owned())
        .await
        .map_err(|_| StorageError::VisibilityTimeout)?
        .map_err(|error| StorageError::NotVisible(io::Error::other(error)))?;
    Ok((permit, tokio::time::Instant::now()))
}

// A blocked syscall can outlive its caller. The closure owns the permit
// until it actually exits, bounding the number of stranded workers.
async fn blocking<T: Send + 'static>(
    deadline: tokio::time::Instant,
    check: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, StorageError> {
    let task = tokio::task::spawn_blocking(move || {
        check_time(deadline.into_std())?;
        let result = check()?;
        check_time(deadline.into_std())?;
        Ok(result)
    });
    tokio::time::timeout_at(deadline, task)
        .await
        .map_err(|_| StorageError::VisibilityTimeout)?
        .map_err(|error| StorageError::NotVisible(io::Error::other(error)))?
        .map_err(|error: io::Error| match error.kind() {
            io::ErrorKind::TimedOut => StorageError::VisibilityTimeout,
            _ => StorageError::NotVisible(error),
        })
}

fn check_time(deadline: Instant) -> io::Result<()> {
    if Instant::now() >= deadline {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

fn open_view(path: &Path, until: Instant) -> io::Result<File> {
    let mut wait = Duration::from_millis(25);
    loop {
        match open_peer(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound && Instant::now() < until => {
                std::thread::sleep(wait.min(until.saturating_duration_since(Instant::now())));
                wait *= 2;
            }
            outcome => return outcome.map(|(file, _)| file),
        }
    }
}

// Resolve each component relative to its parent descriptor. No peer can
// substitute a symlink between an ancestry check and opening the blob.
#[cfg(unix)]
#[allow(
    unsafe_code,
    reason = "openat with O_NOFOLLOW pins each view directory during traversal"
)]
fn open_peer(path: &Path) -> io::Result<(File, u64)> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;

    let mut file = File::open("/")?;
    let relative = path.strip_prefix("/").map_err(io::Error::other)?;
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let std::path::Component::Normal(name) = component else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        let name = CString::new(name.as_bytes())?;
        let mut flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOFOLLOW;
        if components.peek().is_some() {
            flags |= libc::O_DIRECTORY;
            #[cfg(target_os = "linux")]
            {
                flags |= libc::O_PATH;
            }
        }
        // SAFETY: the parent stays open and the NUL-terminated name is valid
        // for the call. O_CREAT is absent so no mode argument is required.
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a successful openat returns a new descriptor owned here.
        file = unsafe { File::from_raw_fd(fd) };
    }
    regular_file(file)
}

#[cfg(not(unix))]
fn open_peer(path: &Path) -> io::Result<(File, u64)> {
    for ancestor in path.ancestors().skip(1) {
        if !ancestor.symlink_metadata()?.is_dir() {
            return Err(io::Error::other("expected a directory in the read view"));
        }
    }
    open_blob(path)
}

fn open_blob(path: &Path) -> io::Result<(File, u64)> {
    let shard = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    if !shard.symlink_metadata()?.is_dir() || !path.symlink_metadata()?.is_file() {
        return Err(io::Error::other("expected a regular blob in its shard"));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    regular_file(options.open(path)?)
}

fn regular_file(file: File) -> io::Result<(File, u64)> {
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::other("expected a regular blob"));
    }
    Ok((file, metadata.len()))
}

fn compare(
    writer: &mut File,
    readers: &mut [Box<dyn Read>],
    mut remaining: u64,
    deadline: Instant,
) -> io::Result<()> {
    let mut expected = vec![0; CHUNK];
    let mut actual = vec![0; CHUNK];
    while remaining > 0 {
        check_time(deadline)?;
        let count = usize::try_from(remaining).unwrap_or(CHUNK).min(CHUNK);
        writer
            .read_exact(&mut expected[..count])
            .map_err(short_read)?;
        for reader in &mut *readers {
            check_time(deadline)?;
            reader
                .read_exact(&mut actual[..count])
                .map_err(short_read)?;
            if expected[..count] != actual[..count] {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "replicated bytes differ",
                ));
            }
        }
        remaining -= count as u64;
    }
    for file in std::iter::once(writer as &mut dyn Read).chain(readers.iter_mut().map(Box::as_mut))
    {
        check_time(deadline)?;
        if file.read(&mut actual[..1])? != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unexpected trailing bytes",
            ));
        }
    }
    Ok(())
}

fn short_read(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::UnexpectedEof {
        io::Error::new(io::ErrorKind::InvalidData, "unexpected end of blob")
    } else {
        error
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presence_time_scales_with_batch_width_and_stays_bounded() {
        assert_eq!(presence_budget(PROBES), PRESENCE_TIMEOUT);
        assert_eq!(presence_budget(25_000), Duration::from_millis(9810));
        assert_eq!(presence_budget(usize::MAX), Duration::from_secs(10));
    }

    #[test]
    fn budget_counts_writer_source_and_every_copy_at_the_configured_rate() {
        const MIB: u64 = 1024 * 1024;
        let roots = [PathBuf::from("/peer"), PathBuf::from("/gateway")];
        let views = ReadViews::new(&roots, None).unwrap();
        assert_eq!(views.budget(0, &Source::Stored), BASE);
        assert_eq!(
            views.budget(256 * MIB, &Source::Stored),
            BASE + Duration::from_secs(96)
        );
        assert_eq!(
            views.budget(256 * MIB, &Source::File("video".into())),
            BASE + Duration::from_secs(128)
        );
        let slow = ReadViews::new(&roots, NonZeroU64::new(4 * MIB)).unwrap();
        assert_eq!(
            slow.budget(256 * MIB + 1, &Source::Bytes(bytes::Bytes::new())),
            BASE + Duration::from_secs(257)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn queue_has_its_own_limit_and_leaves_the_full_verification_budget() {
        let workers = Arc::new(Semaphore::new(0));
        let queued = tokio::time::Instant::now();
        let worker = workers.clone();
        let check = tokio::spawn(async move { acquire(&worker).await });
        tokio::task::yield_now().await;
        tokio::time::advance(2 * BASE).await;
        workers.add_permits(1);
        let (_permit, started) = check.await.unwrap().unwrap();
        assert_eq!(started - queued, 2 * BASE);
        let timeout = acquire(&workers).await.unwrap_err();
        assert!(matches!(timeout, StorageError::VisibilityTimeout));
        assert!(started.elapsed() >= QUEUE);
        assert!(
            timeout.retryable_write()
                && timeout.publication_incomplete()
                && timeout.is_view_delayed()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn timeout_keeps_the_worker_slot_until_the_syscall_finishes() {
        let workers = Arc::new(Semaphore::new(1));
        let (permit, started) = acquire(&workers).await.unwrap();
        let (entered, running) = tokio::sync::oneshot::channel();
        let (resume, stalled) = std::sync::mpsc::channel();
        let check = tokio::spawn(blocking(started + BASE, move || {
            let _permit = permit;
            entered.send(()).unwrap();
            stalled.recv_timeout(Duration::from_secs(10)).unwrap();
            Ok(())
        }));
        running.await.unwrap();
        tokio::time::advance(BASE + Duration::from_millis(10)).await;
        assert!(matches!(
            check.await.unwrap(),
            Err(StorageError::VisibilityTimeout)
        ));
        assert_eq!(workers.available_permits(), 0);
        resume.send(()).unwrap();
        let _all = workers.acquire().await.unwrap();
    }
}
