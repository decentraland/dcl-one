//! The presenter keeps the original bytes. Each child loads just one deck,
//! renders one slide or extracts one clip, writes the result and exits.
//! No presenter credentials, user-supplied paths or download jobs cross the
//! pipe. The parent bounds every allocation independently of the decoder.

use std::io::{self, Read, Write};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{OwnedSemaphorePermit, oneshot};

use super::files::MAX_FILE_SIZE;
use super::render::{Frame, PdfDocument, Picture};
use super::session::RenderError;
use super::wire::{Geometry, SlideVideo};

const MAX_HEADER: usize = 64 * 1024;
const MAX_PNG: usize = 10 * 1024 * 1024;
const MAX_MEMORY: usize = 1024 * 1024 * 1024;
const CPU_SECONDS: u32 = 20;

#[derive(Serialize, Deserialize)]
pub(super) enum Request {
    Slide { index: usize, picture: bool },
    Clip(String),
}

// Use the same URL that limit_videos measured for each viewer link.
// Embedded media retain their original lookup keys.
fn slide_links(videos: Vec<SlideVideo>) -> Vec<(String, Geometry)> {
    videos
        .into_iter()
        .map(|v| {
            let url = super::wire::client_video(&v.url).map_or(v.url, |client| client.url);
            (url, v.geometry)
        })
        .collect()
}

#[derive(Serialize, Deserialize)]
enum Header {
    Invalid,
    Failed,
    Clip(usize),
    Slide {
        count: usize,
        width: u32,
        height: u32,
        videos: Vec<(String, Geometry)>,
        png: usize,
    },
}

pub(super) struct Slide {
    pub count: usize,
    pub frame: Frame,
    pub videos: Vec<SlideVideo>,
    pub picture: Option<Picture>,
}

pub(super) enum Reply {
    Slide(Slide),
    Clip(Bytes),
    Invalid,
    Unrenderable,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid Cast renderer response")
}

fn send(mut out: impl Write, header: Header, data: &[u8], png: &[u8]) -> io::Result<()> {
    let header = serde_json::to_vec(&header)?;
    if header.len() > MAX_HEADER {
        return Err(invalid());
    }
    #[cfg(test)]
    out.write_all(b"CAST\n")?;
    out.write_all(
        &u32::try_from(header.len())
            .map_err(|_| invalid())?
            .to_be_bytes(),
    )?;
    out.write_all(&header)?;
    out.write_all(data)?;
    out.write_all(png)?;
    out.flush()
}

/// Internal child entry point. Called before server configuration or Tokio.
#[doc(hidden)]
pub fn render_once() -> io::Result<()> {
    limits()?;
    let mut input = io::stdin().lock();
    let mut line = String::new();
    io::BufRead::read_line(&mut input.by_ref().take(MAX_HEADER as u64), &mut line)?;
    let request: Request = serde_json::from_str(&line)?;
    let mut file = Vec::new();
    input
        .take(MAX_FILE_SIZE as u64 + 1)
        .read_to_end(&mut file)?;
    if file.len() > MAX_FILE_SIZE {
        return Err(invalid());
    }
    let out = io::BufWriter::new(io::stdout().lock());
    let Ok(doc) = PdfDocument::load(file) else {
        return send(out, Header::Invalid, &[], &[]);
    };
    match request {
        Request::Slide { index, picture } => {
            let count = doc.page_count();
            if count == 0 {
                return send(out, Header::Invalid, &[], &[]);
            }
            // An unwinding decoder panic rejects only this slide. Move the
            // document into the closure so no decoder state can be reused.
            let rendered = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                #[cfg(test)]
                assert!(std::env::var_os("CAST_TEST_RENDER_PANIC").is_none());
                doc.render(index)
            }));
            let Ok(Ok((frame, videos))) = rendered else {
                return send(out, Header::Failed, &[], &[]);
            };
            let png = if picture {
                frame.picture().map_err(io::Error::other)?.1
            } else {
                Bytes::new()
            };
            let header = Header::Slide {
                count,
                width: frame.width,
                height: frame.height,
                videos: slide_links(videos),
                png: png.len(),
            };
            send(out, header, &frame.rgba, &png)
        }
        Request::Clip(url) => match doc.embedded_video(&url) {
            Some(bytes) => send(out, Header::Clip(bytes.len()), &bytes, &[]),
            None => send(out, Header::Failed, &[], &[]),
        },
    }
}

async fn exchange(child: &mut Child, request: Request, file: Bytes) -> io::Result<Reply> {
    let mut input = child.stdin.take().ok_or_else(invalid)?;
    let mut output = child.stdout.take().ok_or_else(invalid)?;
    let header = serde_json::to_vec(&request)?;
    if file.len() > MAX_FILE_SIZE || header.len() >= MAX_HEADER {
        return Err(invalid());
    }
    input.write_all(&header).await?;
    input.write_all(b"\n").await?;
    input.write_all(&file).await?;
    drop(input);
    drop(file);
    #[cfg(test)]
    {
        // libtest prints a preamble before invoking the selected test.
        let mut preamble = Vec::new();
        while !preamble.ends_with(b"CAST\n") {
            if preamble.len() >= 256 {
                return Err(invalid());
            }
            preamble.push(output.read_u8().await?);
        }
    }
    let len = usize::try_from(output.read_u32().await?).map_err(|_| invalid())?;
    if len > MAX_HEADER {
        return Err(invalid());
    }
    let mut header = vec![0; len];
    output.read_exact(&mut header).await?;
    let reply = match (request, serde_json::from_slice::<Header>(&header)?) {
        (_, Header::Invalid) => Reply::Invalid,
        (_, Header::Failed) => Reply::Unrenderable,
        (Request::Clip(_), Header::Clip(size)) if size <= MAX_FILE_SIZE => {
            let mut clip = vec![0; size];
            output.read_exact(&mut clip).await?;
            Reply::Clip(clip.into())
        }
        (
            Request::Slide { index, picture },
            Header::Slide {
                count,
                width,
                height,
                videos,
                png,
            },
        ) if index < count
            && (2..=1920).contains(&width.max(height))
            && (2..=1080).contains(&width.min(height))
            && width.is_multiple_of(2)
            && height.is_multiple_of(2)
            && png <= MAX_PNG
            && picture == (png > 0) =>
        {
            let size = usize::try_from(width * height * 4).map_err(|_| invalid())?;
            let mut rgba = vec![0; size];
            output.read_exact(&mut rgba).await?;
            let frame = Frame {
                width,
                height,
                rgba: Arc::new(rgba),
            };
            let picture = if picture {
                let mut bytes = vec![0; png];
                output.read_exact(&mut bytes).await?;
                Some((hex::encode(&Sha256::digest(&bytes)[..8]), bytes.into()))
            } else {
                None
            };
            let videos = videos
                .into_iter()
                .map(|(url, geometry)| SlideVideo { url, geometry })
                .collect();
            Reply::Slide(Slide {
                count,
                frame,
                videos,
                picture,
            })
        }
        _ => return Err(invalid()),
    };
    if !child.wait().await?.success() {
        return Err(invalid());
    }
    Ok(reply)
}

fn command() -> io::Result<Command> {
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(not(test))]
    cmd.arg("--cast-render");
    #[cfg(test)]
    cmd.args([
        "--exact",
        "cast_presenter::worker::tests::child",
        "--ignored",
        "--nocapture",
        "--quiet",
        "--test-threads=1",
    ])
    .env("CAST_TEST_CHILD", "1");
    Ok(cmd)
}

fn failed(error: io::Error) -> RenderError {
    tracing::warn!(%error, "Cast renderer failed");
    RenderError::Failed("Unable to render the presentation".into())
}

pub(super) async fn run(
    permit: OwnedSemaphorePermit,
    timeout: Duration,
    request: Request,
    file: Bytes,
) -> Result<Reply, RenderError> {
    let child = command()
        .and_then(|mut command| command.spawn())
        .map_err(failed)?;
    supervise(child, permit, timeout, request, file).await
}

async fn supervise(
    mut child: Child,
    permit: OwnedSemaphorePermit,
    timeout: Duration,
    request: Request,
    file: Bytes,
) -> Result<Reply, RenderError> {
    // Keep ownership outside the caller's future. A dropped caller cancels
    // the child, and the slot cannot be reused until wait has reaped it.
    let (mut tx, rx) = oneshot::channel();
    crate::shared::task::spawn(async move {
        let outcome = tokio::select! {
            biased;
            () = tx.closed() => Err(RenderError::TimedOut),
            result = tokio::time::timeout(timeout, exchange(&mut child, request, file)) => {
                match result {
                    // An OS resource kill can look like EOF or a broken pipe
                    // before the wall timeout. A normal document rejection
                    // always arrives as a complete, successful reply.
                    Ok(result) => result.map_err(|error| {
                        tracing::warn!(%error, "Lost Cast renderer response");
                        RenderError::WorkerLost
                    }),
                    Err(_) => Err(RenderError::TimedOut),
                }
            }
        };
        if outcome.is_err() {
            let _ = child.start_kill();
            match child.wait().await {
                Ok(status) => {
                    if !tx.is_closed() {
                        tracing::warn!(%status, "Cast renderer exited without a usable response");
                    }
                }
                Err(error) => {
                    tracing::error!(%error, "Cast renderer could not be reaped");
                    // Fail closed if the OS cannot confirm termination.
                    permit.forget();
                    let _ = tx.send(outcome);
                    return;
                }
            }
        }
        drop(permit);
        let _ = tx.send(outcome);
    });
    rx.await.map_err(|_| failed(invalid()))?
}

// Lower both hard and soft limits. Never relax a service manager's tighter
// budget. Failure to establish a limit must precede reading user bytes.
#[cfg(unix)]
fn limits() -> io::Result<()> {
    use rustix::process::{Resource, Rlimit, getrlimit, setrlimit};
    for (resource, cap) in [
        (Resource::Core, 0),
        (Resource::Cpu, u64::from(CPU_SECONDS)),
        (Resource::As, MAX_MEMORY as u64),
    ] {
        // macOS refuses a limit below the address space already mapped (hundreds of GiB).
        if cfg!(target_os = "macos") && resource == Resource::As {
            continue;
        }
        let inherited = getrlimit(resource);
        let cap = Some(inherited.current.unwrap_or(cap).min(cap));
        setrlimit(
            resource,
            Rlimit {
                current: cap,
                maximum: cap,
            },
        )?;
    }
    Ok(())
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "Win32 job limits are set on the renderer itself before reading a document"
)]
fn limits() -> io::Result<()> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
            JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOB_OBJECT_LIMIT_PROCESS_TIME,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        },
        Threading::GetCurrentProcess,
    };

    let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY
        | JOB_OBJECT_LIMIT_PROCESS_TIME
        | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    info.BasicLimitInformation.ActiveProcessLimit = 1;
    info.BasicLimitInformation.PerProcessUserTimeLimit = i64::from(CPU_SECONDS) * 10_000_000;
    info.ProcessMemoryLimit = MAX_MEMORY;
    let size = u32::try_from(size_of_val(&info)).map_err(io::Error::other)?;
    // SAFETY: unnamed private job with default security. The sole handle
    // is owned until assignment. The OS keeps the job and its limits alive
    // while this process belongs to it. The information pointer and byte
    // count refer to the same initialized structure for the entire call.
    unsafe {
        let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(handle);
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast(),
            size,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) enum TestChild {
    Hang(oneshot::Sender<()>),
    Exit,
    RenderPanic,
}

#[cfg(test)]
pub(super) async fn test_run(
    permit: OwnedSemaphorePermit,
    timeout: Duration,
    mode: TestChild,
    request: Request,
    file: Bytes,
) -> Result<Reply, RenderError> {
    let mut command = command().map_err(failed)?;
    match &mode {
        TestChild::Hang(_) => command.env("CAST_TEST_HANG", "1"),
        TestChild::Exit => command.env("CAST_TEST_EXIT", "1"),
        TestChild::RenderPanic => command.env("CAST_TEST_RENDER_PANIC", "1"),
    };
    let child = command.spawn().map_err(failed)?;
    if let TestChild::Hang(started) = mode {
        let _ = started.send(());
    }
    supervise(child, permit, timeout, request, file).await
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    reason = "unexpected test setup or child output must fail the test"
)]
mod tests {
    use super::*;
    use tokio::sync::Semaphore;

    #[test]
    #[ignore = "entry point for a subprocess with piped stdio"]
    fn child() {
        if std::env::var_os("CAST_TEST_CHILD").is_none() {
            return;
        }
        if std::env::var_os("CAST_TEST_HANG").is_some() {
            std::thread::sleep(Duration::from_secs(60));
        }
        if std::env::var_os("CAST_TEST_EXIT").is_some() {
            std::process::exit(1);
        }
        std::process::exit(i32::from(render_once().is_err()));
    }

    async fn stuck(pool: &Arc<Semaphore>, timeout: Duration) -> Result<Reply, RenderError> {
        let permit = pool.clone().acquire_owned().await.unwrap();
        test_run(
            permit,
            timeout,
            TestChild::Hang(oneshot::channel().0),
            Request::Clip(String::new()),
            Bytes::new(),
        )
        .await
    }

    #[test]
    fn worker_links_fit_when_the_public_links_fit() {
        let link = SlideVideo {
            url: format!("https://youtu.be/12345678901?unused={}", "x".repeat(9000)),
            geometry: Geometry {
                x: 1,
                y: 2,
                width: 3,
                height: 4,
            },
        };
        let mut videos = vec![link; 8];
        super::super::render::limit_videos(&mut videos);
        assert_eq!(videos.len(), 8);
        assert!(videos.iter().map(|v| v.url.len()).sum::<usize>() > MAX_HEADER);
        let links = slide_links(videos);
        assert!(
            links
                .iter()
                .all(|(url, _)| url == "https://www.youtube.com/watch?v=12345678901")
        );
        assert!(serde_json::to_vec(&links).unwrap().len() < MAX_HEADER);
    }

    #[tokio::test]
    async fn a_slide_keeps_its_embedded_clip_key_across_the_pipe() {
        let pool = Arc::new(Semaphore::new(1));
        let deck = Bytes::from(super::super::render::pptx_tests::deck());
        let render = async |request| {
            let slot = pool.clone().acquire_owned().await.unwrap();
            run(slot, Duration::from_secs(30), request, deck.clone())
                .await
                .unwrap_or_else(|_| panic!("renderer failed"))
        };
        let Reply::Slide(slide) = render(Request::Slide {
            index: 0,
            picture: false,
        })
        .await
        else {
            panic!("expected first slide");
        };
        assert_eq!(slide.count, 2);
        assert_eq!((slide.frame.width, slide.frame.height), (1920, 1080));
        assert!(slide.picture.is_none());
        let key = slide.videos[0].url.clone();
        assert!(key.starts_with("embedded:"));
        let Reply::Clip(clip) = render(Request::Clip(key)).await else {
            panic!("expected clip");
        };
        assert_eq!(clip.as_ref(), b"opaque media");
        assert_eq!(pool.available_permits(), 1);
    }

    #[tokio::test]
    async fn timeout_and_cancellation_reap_before_reusing_the_slot() {
        let pool = Arc::new(Semaphore::new(1));
        assert!(matches!(
            stuck(&pool, Duration::from_millis(100)).await,
            Err(RenderError::TimedOut)
        ));
        assert_eq!(pool.available_permits(), 1);
        let result = tokio::time::timeout(
            Duration::from_millis(100),
            stuck(&pool, Duration::from_secs(30)),
        )
        .await;
        assert!(result.is_err());
        let permit = tokio::time::timeout(Duration::from_secs(5), pool.acquire())
            .await
            .unwrap()
            .unwrap();
        drop(permit);
    }
}
