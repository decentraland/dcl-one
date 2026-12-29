//! Self-hosted asynchronous conversion. A single writer owns the spool and
//! publishes into a disjoint, passive object directory on the same volume.
use crate::{config::Config, convert_validated, event};
use abgen::space::{object_headers, object_path, persist_file, Space};
use anyhow::{ensure, Context, Result};
use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, StatusCode},
    response::Response,
    routing::{get, post},
    Router,
};
use serde::{Deserialize, Serialize};
use std::{collections::VecDeque, env, fs, path::PathBuf, sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, oneshot};
use tokio_util::io::ReaderStream;

// Even at the conversion deadline a waiting job starts well within the
// node's one-hour verification window. Extra submissions get backpressure.
const CAPACITY: usize = 2;
const DEADLINE: Duration = Duration::from_secs(900);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Job {
    entity_id: String,
    content_server_url: String,
}

impl Job {
    fn valid(&self, origin: &str) -> bool {
        abgen::content_hash::is_canonical_cid(&self.entity_id)
            && matches!(
                self.content_server_url.strip_prefix(origin),
                Some("/content" | "/worlds-content-server")
            )
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Pending {
    job: Job,
    starts: u8,
}

struct Queue {
    path: PathBuf,
    pending: VecDeque<Pending>,
    _lock: fs::File,
}

impl Queue {
    fn open(root: &std::path::Path, origin: &str) -> Result<Self> {
        let lock = fs::File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(root.join("worker.lock"))?;
        lock.try_lock()
            .context("exclusive worker volume required")?;
        let path = root.join("queue.json");
        let pending: VecDeque<Pending> = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => VecDeque::new(),
            Err(e) => return Err(e.into()),
        };
        ensure!(
            pending.len() <= CAPACITY && pending.iter().all(|p| p.job.valid(origin)),
            "invalid pending jobs or changed worker origin"
        );
        Ok(Self {
            path,
            pending,
            _lock: lock,
        })
    }

    fn save(&self) -> Result<()> {
        persist_file(&self.path, &serde_json::to_vec(&self.pending)?)
    }

    fn accept(&mut self, job: Job) -> Result<StatusCode> {
        if self.pending.iter().any(|p| p.job == job) {
            return Ok(StatusCode::ACCEPTED);
        }
        if self.pending.len() >= CAPACITY {
            return Ok(StatusCode::TOO_MANY_REQUESTS);
        }
        self.pending.push_back(Pending { job, starts: 0 });
        self.save()?;
        eprintln!("worker: accepted, pending={}", self.pending.len());
        Ok(StatusCode::ACCEPTED)
    }
}

type Submission = (Job, oneshot::Sender<StatusCode>);

#[derive(Clone)]
struct App {
    origin: String,
    authorization: Arc<[u8]>,
    objects: PathBuf,
    submit: mpsc::Sender<Submission>,
}

async fn submit(State(app): State<App>, headers: HeaderMap, body: Bytes) -> StatusCode {
    let Some(bearer) = headers.get(header::AUTHORIZATION) else {
        return StatusCode::UNAUTHORIZED;
    };
    if !bool::from(app.authorization.ct_eq(bearer.as_bytes())) {
        return StatusCode::UNAUTHORIZED;
    }
    let job = match serde_json::from_slice::<Job>(&body) {
        Ok(job) if job.valid(&app.origin) => job,
        _ => return StatusCode::BAD_REQUEST,
    };
    let (tx, rx) = oneshot::channel();
    if app.submit.try_send((job, tx)).is_err() {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    rx.await.unwrap_or(StatusCode::SERVICE_UNAVAILABLE)
}

async fn read(State(app): State<App>, Path(key): Path<String>) -> Result<Response, StatusCode> {
    let path = object_path(&app.objects, &key).map_err(|_| StatusCode::NOT_FOUND)?;
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => {
                StatusCode::NOT_FOUND
            }
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        })?;
    let meta = file
        .metadata()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if !meta.is_file() {
        return Err(StatusCode::NOT_FOUND);
    }
    let headers = object_headers(&key);
    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, headers.content_type)
        .header(header::CACHE_CONTROL, headers.cache_control)
        .header(header::CONTENT_LENGTH, meta.len());
    if let Some(encoding) = headers.content_encoding {
        builder = builder.header(header::CONTENT_ENCODING, encoding);
    }
    builder
        .body(Body::from_stream(ReaderStream::new(file)))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

fn convert(job: Job, objects: PathBuf) -> Result<serde_json::Value> {
    let scratch = tempfile::tempdir()?;
    let mut config = Config::from_env();
    config.cache_dir = scratch.path().join("cache").to_string_lossy().into_owned();
    config.out_root = scratch.path().join("out");
    let request = event::Job {
        entity_id: job.entity_id,
        content_server_url: Some(job.content_server_url.clone()),
        force: false,
        receive_count: 1,
    };
    convert_validated(
        &config,
        &request,
        &job.content_server_url,
        Some(Arc::new(Space::directory(objects))),
    )
}

// Only this task mutates the spool. Keep the active job on disk throughout
// conversion. On I/O failure stop before acknowledging any further jobs.
async fn run(
    mut queue: Queue,
    objects: PathBuf,
    mut submissions: mpsc::Receiver<Submission>,
) -> Result<()> {
    loop {
        let Some(front) = queue.pending.front_mut() else {
            let (job, reply) = submissions
                .recv()
                .await
                .context("submission channel closed")?;
            let _ = reply.send(queue.accept(job)?);
            continue;
        };
        if front.starts >= 3 {
            eprintln!(
                "worker: crash limit for {}, deferring to Catalyst verification",
                front.job.entity_id
            );
        } else {
            front.starts += 1;
            let job = front.job.clone();
            let id = job.entity_id.clone();
            queue.save()?;
            let root = objects.clone();
            let mut task = tokio::task::spawn_blocking(move || convert(job, root));
            let deadline = tokio::time::sleep(DEADLINE);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    result = &mut task => {
                        match result? {
                            Ok(summary) => eprintln!("worker: {id} {summary}"),
                            Err(error) => eprintln!("worker: {id} conversion failed: {error:#}"),
                        }
                        break;
                    }
                    Some((job, reply)) = submissions.recv() => {
                        let _ = reply.send(queue.accept(job)?);
                    }
                    _ = &mut deadline => anyhow::bail!("conversion deadline exceeded for {id}"),
                }
            }
        }
        // The node retries conversion errors after checking the result store.
        queue.pending.pop_front();
        queue.save()?;
    }
}

fn token() -> Result<String> {
    let raw = match (
        env::var("ABGEN_WORKER_TOKEN").ok(),
        env::var_os("ABGEN_WORKER_TOKEN_FILE"),
    ) {
        (Some(value), None) => value,
        (None, Some(path)) => fs::read_to_string(path)?,
        _ => anyhow::bail!("set exactly one of ABGEN_WORKER_TOKEN or ABGEN_WORKER_TOKEN_FILE"),
    };
    let token = raw.trim();
    ensure!(
        (32..=256).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_graphic()),
        "ABGEN_WORKER_TOKEN requires 32 to 256 visible ASCII bytes"
    );
    Ok(token.to_string())
}

pub fn serve() -> Result<()> {
    for name in [
        "ABGEN_SNS_TOPIC_ARN",
        "ABGEN_REDIS_URL",
        "ABGEN_S3_ENDPOINT",
        "ABGEN_S3_BUCKET",
        "ABGEN_SCENERUN_FUNCTION",
    ] {
        ensure!(
            env::var_os(name).is_none_or(|v| v.is_empty()),
            "unset {name} for a self-hosted worker"
        );
    }
    let origin = env::var("ABGEN_WORKER_ORIGIN").context("set ABGEN_WORKER_ORIGIN")?;
    let origin = origin.trim_end_matches('/').to_owned();
    let url = url::Url::parse(&origin)?;
    let local = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    ensure!(
        url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && (url.scheme() == "https" || (local && url.scheme() == "http")),
        "ABGEN_WORKER_ORIGIN must be an HTTPS origin or literal loopback HTTP origin"
    );
    let authorization = format!("Bearer {}", token()?);
    let root = PathBuf::from(env::var("ABGEN_WORKER_DIR").context("set ABGEN_WORKER_DIR")?);
    ensure!(root.is_absolute(), "ABGEN_WORKER_DIR must be absolute");
    let objects = root.join("objects");
    fs::create_dir_all(&objects)?;
    let queue = Queue::open(&root, &origin)?;
    let cfg = Config::from_env();
    if cfg.lods_enabled {
        ensure!(
            cfg!(target_os = "linux"),
            "self-hosted scene execution requires Linux"
        );
        ensure!(env::var("ABGEN_SANDBOX_SECCOMP").unwrap_or_else(|_| "required".into()) == "required"
                && env::var_os("ABGEN_SANDBOX_PARENT_MEMORY").is_none(),
                "self-hosted LODs require the local sandbox with mandatory seccomp and parent isolation");
        abgen::lodgen::scenerun::sandbox::check().context("scene sandbox self-test")?;
    }
    ensure!(
        cfg.platforms == ["windows", "mac"],
        "worker requires PLATFORMS=windows,mac"
    );
    let bind = env::var("ABGEN_WORKER_BIND").unwrap_or_else(|_| "127.0.0.1:5148".into());
    let addr: std::net::SocketAddr = bind.parse()?;
    crate::init();
    let (submit_tx, rx) = mpsc::channel(4);
    let app = Router::new()
        .route("/ping", get(|| async { "ok" }))
        .route("/jobs", post(submit))
        .route("/results/{*key}", get(read))
        .layer(DefaultBodyLimit::max(4096))
        .with_state(App {
            origin,
            authorization: authorization.into_bytes().into(),
            objects: objects.clone(),
            submit: submit_tx,
        });
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let result = runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind(addr).await?;
        tokio::select! {
            result = axum::serve(listener, app) => Ok(result?),
            result = run(queue, objects, rx) => result,
        }
    });
    // A deadline cannot cancel a blocking codec. Exit and replay on restart.
    runtime.shutdown_background();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://content.example.org";

    fn job(name: &str) -> Job {
        Job {
            entity_id: abgen::content_hash::hash_v1(name.as_bytes()),
            content_server_url: format!("{ORIGIN}/content"),
        }
    }

    #[test]
    fn restart_keeps_one_copy_and_the_attempt_bound() {
        let dir = tempfile::tempdir().unwrap();
        let mut queue = Queue::open(dir.path(), ORIGIN).unwrap();
        assert!(Queue::open(dir.path(), ORIGIN).is_err());
        assert_eq!(queue.accept(job("one")).unwrap(), StatusCode::ACCEPTED);
        queue.pending[0].starts = 1;
        queue.save().unwrap();
        drop(queue);
        assert!(Queue::open(dir.path(), "https://different.example.org").is_err());
        let mut queue = Queue::open(dir.path(), ORIGIN).unwrap();
        assert_eq!(queue.accept(job("one")).unwrap(), StatusCode::ACCEPTED);
        assert_eq!(queue.accept(job("two")).unwrap(), StatusCode::ACCEPTED);
        assert_eq!(
            queue.accept(job("three")).unwrap(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(queue.pending[0].starts, 1);
        assert_eq!(queue.pending[1].job, job("two"));
    }

    #[tokio::test]
    async fn interrupted_job_stops_replaying_after_three_starts() {
        let dir = tempfile::tempdir().unwrap();
        let mut queue = Queue::open(dir.path(), ORIGIN).unwrap();
        queue.accept(job("interrupted")).unwrap();
        queue.pending[0].starts = 3;
        queue.save().unwrap();
        drop(queue);
        let queue = Queue::open(dir.path(), ORIGIN).unwrap();
        let (tx, rx) = mpsc::channel(1);
        drop(tx);
        let error = run(queue, dir.path().join("objects"), rx)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "submission channel closed");
        assert!(Queue::open(dir.path(), ORIGIN).unwrap().pending.is_empty());
        fs::write(dir.path().join("queue.json"), b"[").unwrap();
        assert!(Queue::open(dir.path(), ORIGIN).is_err());
    }

    #[test]
    fn an_unwritable_spool_cannot_acknowledge_a_job() {
        let dir = tempfile::tempdir().unwrap();
        let mut queue = Queue::open(dir.path(), ORIGIN).unwrap();
        fs::create_dir(&queue.path).unwrap();
        assert!(queue.accept(job("one")).is_err());
    }

    #[test]
    fn results_are_complete_regular_objects_under_the_private_root() {
        let dir = tempfile::tempdir().unwrap();
        let space = Space::directory(dir.path().to_owned());
        for key in [
            "../queue.json",
            "/root",
            "dir/../escape",
            "dir//escape",
            ".tmp",
            "a\\b",
        ] {
            assert!(space.put(key, b"no").is_err());
            assert!(space.get(key).is_err());
        }
        let key = "manifest/example.json";
        assert_eq!(space.get_status(key).unwrap(), 404);
        space.put(key, b"first").unwrap();
        assert!(space.head(key).unwrap());
        space.put(key, b"next").unwrap();
        assert_eq!(space.get(key).unwrap().unwrap(), b"next");
        assert_eq!(space.get_status(key).unwrap(), 200);
    }
}
