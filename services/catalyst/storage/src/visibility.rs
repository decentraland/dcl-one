//! Compare immutable published files through the reader mounts supplied by the operator.

use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Semaphore;

use crate::{StorageError, resolve_file_path};

const DEADLINE: Duration = Duration::from_secs(5);
const GRACE: Duration = Duration::from_millis(750);
const WORKERS: usize = 8;
const CHUNK: usize = 64 * 1024;

pub(super) enum Source {
    Stored,
    Bytes(bytes::Bytes),
    File(PathBuf),
}

pub(super) struct ReadViews {
    roots: Arc<[PathBuf]>,
    workers: Arc<Semaphore>,
}

impl ReadViews {
    pub(super) fn new(roots: &[PathBuf]) -> Option<Self> {
        (!roots.is_empty()).then(|| Self {
            roots: roots.into(),
            workers: Arc::new(Semaphore::new(WORKERS)),
        })
    }

    pub(super) async fn verify(
        &self,
        root: &Path,
        hash: &str,
        source: Source,
    ) -> Result<(), StorageError> {
        let local = resolve_file_path(root, hash)?;
        let roots = self.roots.clone();
        let hash = hash.to_owned();
        self.run(move |deadline| {
            let mut writer = open_blob(&local)?;
            let mut readers: Vec<Box<dyn Read>> = Vec::with_capacity(roots.len() + 1);
            match source {
                Source::Stored => (),
                Source::Bytes(bytes) => readers.push(Box::new(io::Cursor::new(bytes))),
                Source::File(path) => readers.push(Box::new(open_blob(&path)?)),
            }
            // A single grace period covers all mounts. Retry only missing paths,
            // before reading any bytes. A different copy fails immediately.
            let until = deadline.min(Instant::now() + GRACE);
            for root in roots.iter() {
                let path = resolve_file_path(root, &hash).map_err(io::Error::other)?;
                readers.push(Box::new(open_view(&path, until)?));
            }
            compare(&mut writer, &mut readers, deadline)
        })
        .await
        .map_err(StorageError::NotVisible)
    }

    async fn run(
        &self,
        check: impl FnOnce(Instant) -> io::Result<()> + Send + 'static,
    ) -> io::Result<()> {
        let deadline = Instant::now() + DEADLINE;
        tokio::time::timeout_at(deadline.into(), async {
            let permit = self
                .workers
                .clone()
                .acquire_owned()
                .await
                .map_err(io::Error::other)?;
            // A blocked syscall can outlive its caller. Keep the slot until the worker exits.
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                check(deadline)
            })
            .await
            .map_err(io::Error::other)?
        })
        .await
        .map_err(|_| io::ErrorKind::TimedOut)?
    }
}

fn open_view(path: &Path, until: Instant) -> io::Result<File> {
    let mut wait = Duration::from_millis(25);
    loop {
        match open_blob(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound && Instant::now() < until => {
                std::thread::sleep(wait.min(until.saturating_duration_since(Instant::now())));
                wait *= 2;
            }
            outcome => return outcome,
        }
    }
}

fn open_blob(path: &Path) -> io::Result<File> {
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
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("expected a regular blob"));
    }
    Ok(file)
}

fn compare(writer: &mut File, readers: &mut [Box<dyn Read>], deadline: Instant) -> io::Result<()> {
    let mut expected = vec![0; CHUNK];
    let mut actual = vec![0; CHUNK];
    let mut remaining = writer.metadata()?.len();
    while remaining > 0 {
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let count = usize::try_from(remaining).unwrap_or(CHUNK).min(CHUNK);
        writer.read_exact(&mut expected[..count])?;
        for reader in &mut *readers {
            reader.read_exact(&mut actual[..count])?;
            if expected[..count] != actual[..count] {
                return Err(io::Error::other("replicated bytes differ"));
            }
        }
        remaining -= count as u64;
    }
    for file in std::iter::once(writer as &mut dyn Read).chain(readers.iter_mut().map(Box::as_mut))
    {
        if file.read(&mut actual[..1])? != 0 {
            return Err(io::Error::other("unexpected trailing bytes"));
        }
    }
    if Instant::now() >= deadline {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn timeout_keeps_the_worker_slot_until_the_syscall_finishes() {
        let views = Arc::new(ReadViews::new(&[PathBuf::from("/peer")]).unwrap());
        let (entered, started) = tokio::sync::oneshot::channel();
        let (resume, stalled) = std::sync::mpsc::channel();
        let worker = views.clone();
        let check = tokio::spawn(async move {
            worker
                .run(move |_| {
                    entered.send(()).unwrap();
                    stalled.recv_timeout(Duration::from_secs(10)).unwrap();
                    Ok(())
                })
                .await
        });
        started.await.unwrap();
        tokio::time::advance(DEADLINE + Duration::from_millis(10)).await;
        assert_eq!(
            check.await.unwrap().unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        assert_eq!(views.workers.available_permits(), WORKERS - 1);
        resume.send(()).unwrap();
        let _all = views
            .workers
            .acquire_many(u32::try_from(WORKERS).unwrap())
            .await
            .unwrap();
    }
}
