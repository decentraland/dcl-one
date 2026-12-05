use super::*;
use crate::{
    failed_remotes::Repeat, ipfs_path::IpfsType, ContentMap, EndpointConfig, IpfsEntity,
    RealmConfig, ServerAbout,
};
use common::sync::MutexExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{Notify, Semaphore},
    time::timeout,
};

const LIMIT: Duration = Duration::from_secs(10);
const OK: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx";
const BUSY: &[u8] = b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const UNAVAILABLE: &[u8] =
    b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

struct Server(TcpListener);

impl Server {
    async fn start() -> Self {
        Self(TcpListener::bind("127.0.0.1:0").await.unwrap())
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}/{path}", self.0.local_addr().unwrap())
    }

    async fn next(&self, path: &str) -> TcpStream {
        let (socket, _) = self.0.accept().await.unwrap();
        let mut request = BufReader::new(socket);
        let mut line = String::new();
        request.read_line(&mut line).await.unwrap();
        assert_eq!(
            line.split_whitespace().nth(1),
            Some(format!("/{path}").as_str())
        );
        loop {
            line.clear();
            assert!(request.read_line(&mut line).await.unwrap() > 0);
            if line == "\r\n" {
                break;
            }
        }
        request.into_inner()
    }

    async fn reply(&self, path: &str, response: &[u8]) {
        self.next(path).await.write_all(response).await.unwrap();
    }
}

fn ipfs() -> Arc<IpfsIo> {
    IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
    Arc::new(IpfsIo::new(
        false,
        Box::new(FileAssetReader::new("assets")),
        None,
        Default::default(),
        1,
        #[cfg(feature = "ipfs_debug")]
        tokio::sync::mpsc::unbounded_channel().0,
    ))
}

fn asset(
    io: &Arc<IpfsIo>,
    server: &Server,
    path: &str,
    owner: Option<&str>,
) -> tokio::task::JoinHandle<Result<SharedBytes, AssetReaderError>> {
    tokio::spawn(io.clone().download(
        1,
        path.into(),
        server.url(path),
        None,
        owner.map(str::to_owned),
    ))
}

fn shared(io: &Arc<IpfsIo>, server: &Server, path: &str, owner: &str) -> SharedReader {
    let (reader, task) = io.share_download(
        CacheKey::Url(path.to_owned()),
        1,
        path.into(),
        server.url(path),
        Some(owner.to_owned()),
    );
    if let Some(task) = task {
        IoTaskPool::get().spawn_compat(task).detach();
    }
    reader
}

async fn until(condition: impl Fn() -> bool) {
    while !condition() {
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn retry_uses_live_priorities_after_another_download_completes_in_backoff() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        io.register_download_priority("retry", LoadPriority::TOP);
        io.register_download_priority("competitor", LoadPriority::SCENE_PENDING);
        io.register_download_priority("first-reader", LoadPriority::TOP);
        let (first_reader, attempts) = DownloadReaders::first(
            &io.request_slots,
            Some("first-reader".to_owned()),
            None,
            None,
        );
        let owners = first_reader.readers.clone();
        let sleeping = Arc::new(Notify::new());
        let resume = Arc::new(Notify::new());
        let retry = {
            let io = io.clone();
            let sleeping = sleeping.clone();
            let resume = resume.clone();
            let request = io.client.get(server.url("retry")).build().unwrap();
            tokio::spawn(async move {
                io.fetch_request_inner(
                    attempts,
                    request,
                    &io.client,
                    FetchPolicy {
                        headers_timeout: LIMIT,
                        idle_timeout: LIMIT,
                        max_attempts: 4,
                    },
                    None,
                    |delay| {
                        assert_eq!(delay, Duration::from_secs(60));
                        sleeping.notify_one();
                        resume.notified()
                    },
                )
                .await
            })
        };

        server.reply("retry", BUSY).await;
        sleeping.notified().await;
        assert!(!io.request_slots.has_waiters());
        let other = asset(&io, &server, "during-backoff", None);
        server.reply("during-backoff", OK).await;
        assert_eq!(other.await.unwrap().unwrap().as_ref(), b"x");

        let blocker = io.request_slots.try_acquire().unwrap();
        let unowned = asset(&io, &server, "unowned", None);
        until(|| io.request_slots.waiting() == 1).await;
        let older = asset(&io, &server, "older-in-tier", Some("retry"));
        until(|| io.request_slots.waiting() == 2).await;
        // A different scene needs these bytes during backoff. Its retry must re-enter behind
        // older-in-tier but ahead of unowned, without keeping first-reader's top rank.
        let _reader = owners.try_register(Some("retry".to_owned())).unwrap();
        drop(first_reader);
        resume.notify_one();
        until(|| io.request_slots.waiting() == 3).await;
        let competitor = asset(&io, &server, "competitor", Some("competitor"));
        until(|| io.request_slots.waiting() == 4).await;
        // The retry is both older and initially better. Only the new keys give the competitor this grant.
        io.update_download_priorities([
            ("retry", LoadPriority::SCENE_PENDING),
            ("competitor", LoadPriority::TOP),
        ]);
        drop(blocker);
        server.reply("competitor", OK).await;
        server.reply("older-in-tier", OK).await;
        server.reply("retry", OK).await;
        server.reply("unowned", OK).await;
        assert_eq!(older.await.unwrap().unwrap().as_ref(), b"x");
        assert_eq!(unowned.await.unwrap().unwrap().as_ref(), b"x");
        assert_eq!(competitor.await.unwrap().unwrap().as_ref(), b"x");
        assert!(matches!(retry.await.unwrap(), Ok(response) if response.body == b"x"));
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 6);
        assert_eq!(io.request_metrics.retries.load(Ordering::Relaxed), 1);
        assert_eq!(
            io.request_metrics.status_failures.load(Ordering::Relaxed),
            1
        );
        assert_eq!(io.request_metrics.bytes.load(Ordering::Relaxed), 5);
        let downloads = io.download_stats();
        assert_eq!(downloads.bytes, 4, "only completed assets count here");
        assert!(downloads.mean_first_byte_ms().is_some());
        assert!(!io.request_slots.has_waiters());
        assert!(io.request_slots.try_acquire().is_some());
    })
    .await
    .expect("priority retry did not finish");
}

#[tokio::test]
async fn preview_delay_leaves_the_slot_free_and_shared_readers_can_cancel() {
    timeout(LIMIT, async {
        let mut io = ipfs();
        Arc::get_mut(&mut io).unwrap().is_preview = true;
        io.preview_delay_ms.store(60_000, Ordering::Relaxed);
        let server = Server::start().await;
        let first = shared(&io, &server, "preview", "first");
        let second = shared(&io, &server, "preview", "second");
        assert!(Arc::ptr_eq(&first.download, &second.download));
        assert_eq!(io.request_slots.available_permits(), 1);
        drop(first);
        assert_eq!(io.in_flight.lock_ignore_poison().len(), 1);
        drop(second);
        until(|| io.in_flight.lock_ignore_poison().is_empty()).await;
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 0);
        assert_eq!(io.request_slots.available_permits(), 1);
    })
    .await
    .expect("delayed download survived its last reader");
}

#[tokio::test]
async fn a_503_without_retry_after_is_retried_after_a_growing_wait() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let (_reader, attempts) = DownloadReaders::first(&io.request_slots, None, None, None);
        let waits = Arc::new(std::sync::Mutex::new(Vec::new()));
        let fetched = {
            let io = io.clone();
            let waits = waits.clone();
            let request = io.client.get(server.url("flaky")).build().unwrap();
            tokio::spawn(async move {
                io.fetch_request_inner(
                    attempts,
                    request,
                    &io.client,
                    FetchPolicy {
                        headers_timeout: LIMIT,
                        idle_timeout: LIMIT,
                        max_attempts: 4,
                    },
                    None,
                    move |delay| {
                        waits.lock_ignore_poison().push(delay);
                        async {}
                    },
                )
                .await
            })
        };

        server.reply("flaky", UNAVAILABLE).await;
        server.reply("flaky", UNAVAILABLE).await;
        server.reply("flaky", OK).await;
        assert!(matches!(fetched.await.unwrap(), Ok(response) if response.body == b"x"));
        assert_eq!(
            *waits.lock_ignore_poison(),
            [Duration::from_millis(500), Duration::from_millis(1000)]
        );
    })
    .await
    .expect("the 503 retries did not finish");
}

#[tokio::test]
async fn a_content_fetch_uses_exactly_one_ticket_on_its_own_gate() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let previous = io.request_slots.ticket(None).seq;
        let request = io.client.get(server.url("content")).build().unwrap();
        let (content, ()) = tokio::join!(
            io.fetch_request(request, io.client.clone(), LIMIT, LIMIT, None),
            server.reply("content", OK),
        );
        assert!(matches!(content, Ok(response) if response.body == b"x"));
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 1);
        assert_eq!(io.request_slots.ticket(None).seq, previous + 2);
        assert!(io.request_slots.try_acquire().is_some());
    })
    .await
    .expect("a content fetch blocked on its single slot");
}

#[tokio::test]
async fn dropping_shared_readers_withdraws_only_the_last_claim_of_each_owner() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        io.register_download_priority("near", LoadPriority::TOP);
        io.register_download_priority("mid", LoadPriority::SCENE_PENDING);
        let blocker = io.request_slots.try_acquire().unwrap();
        let far = shared(&io, &server, "shared", "far");
        until(|| io.request_slots.waiting() == 1).await;
        let near1 = shared(&io, &server, "shared", "near");
        let near2 = shared(&io, &server, "shared", "near");
        let mid = asset(&io, &server, "mid", Some("mid"));
        until(|| io.request_slots.waiting() == 3).await;
        drop(near1);
        assert_eq!(io.request_slots.waiting(), 3);
        drop(near2);
        assert_eq!(io.request_slots.waiting(), 2);
        drop(blocker);
        server.reply("mid", OK).await;
        server.reply("shared", OK).await;
        assert_eq!(mid.await.unwrap().unwrap().as_ref(), b"x");
        let mut result = far.result();
        assert!(matches!(&*result.wait_for(Option::is_some).await.unwrap(), Some(Ok(bytes)) if bytes.as_ref() == b"x"));
        assert!(io.in_flight.lock_ignore_poison().is_empty());
    }).await.expect("shared reader priority did not settle");
}

#[tokio::test]
async fn last_shared_reader_cancels_a_queued_attempt_and_a_retry_timer() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let blocker = io.request_slots.try_acquire().unwrap();
        let queued = shared(&io, &server, "queued", "scene");
        until(|| io.request_slots.has_waiters()).await;
        let queued_handle = queued.download.clone();
        drop(queued);
        until(|| !io.request_slots.has_waiters() && io.in_flight.lock_ignore_poison().is_empty())
            .await;
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 0);
        drop(queued_handle);
        drop(blocker);

        let sleeping = shared(&io, &server, "sleeping", "scene");
        server.reply("sleeping", BUSY).await;
        until(|| io.request_metrics.status_failures.load(Ordering::Relaxed) == 1).await;
        let sleeping_handle = sleeping.download.clone();
        drop(sleeping);
        until(|| io.in_flight.lock_ignore_poison().is_empty()).await;
        drop(sleeping_handle);
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 1);
        assert_eq!(io.request_metrics.retries.load(Ordering::Relaxed), 0);
        assert!(io.request_slots.try_acquire().is_some());
    })
    .await
    .expect("a cancelled shared download retained its entry or permit");
}

#[tokio::test]
async fn immediate_timeout_retry_yields_to_an_older_unowned_request() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let request = io.client.get(server.url("retry")).build().unwrap();
        let blocker = io.request_slots.try_acquire().unwrap();
        let caller = io.clone();
        let retry = tokio::spawn(async move {
            caller
                .fetch_request(
                    request,
                    caller.client.clone(),
                    Duration::from_millis(500),
                    LIMIT,
                    None,
                )
                .await
        });
        until(|| io.request_slots.waiting() == 1).await;
        let other = asset(&io, &server, "waiting", None);
        until(|| io.request_slots.waiting() == 2).await;
        drop(blocker);
        let stalled = server.next("retry").await;
        server.reply("waiting", OK).await;
        server.reply("retry", OK).await;
        assert_eq!(other.await.unwrap().unwrap().as_ref(), b"x");
        assert!(matches!(retry.await.unwrap(), Ok(response) if response.body == b"x"));
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 3);
        assert_eq!(io.request_metrics.retries.load(Ordering::Relaxed), 1);
        drop(stalled);
    })
    .await
    .expect("immediate timeout retry did not rejoin the unowned queue");
}

#[tokio::test]
async fn a_stale_upgrade_cannot_revive_a_download_after_its_last_reader_left() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let old = shared(&io, &server, "same", "first-scene");
        server.reply("same", BUSY).await;
        until(|| io.request_metrics.status_failures.load(Ordering::Relaxed) == 1).await;
        let blocker = io.request_slots.try_acquire().unwrap();

        // A lookup upgraded the weak reference just before the last real reader left.
        let stale = old.download.clone();
        let mut old_result = old.result();
        drop(old);
        let (new, task) = io.share_download(CacheKey::Url("same".into()), 2, "same".into(),
            server.url("same"), Some("next-scene".into()));
        IoTaskPool::get().spawn_compat(task.expect("a generation with zero readers is terminal")).detach();
        assert!(!Arc::ptr_eq(&new.download, &stale));
        // A stale lookup can still hold the task handle when the last real reader goes.
        assert!(old_result.changed().await.is_err());
        drop(stale);
        until(|| io.request_slots.has_waiters()).await;
        assert_eq!(io.in_flight.lock_ignore_poison().len(), 1, "old cleanup must preserve the replacement");
        drop(blocker);
        server.reply("same", OK).await;
        let mut result = new.result();
        assert!(matches!(&*result.wait_for(Option::is_some).await.unwrap(), Some(Ok(bytes)) if bytes.as_ref() == b"x"));
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 2);
        assert_eq!(io.request_metrics.retries.load(Ordering::Relaxed), 0);
    }).await.expect("replacement did not get its own attempt");
}

fn cache_fixture(label: &str) -> (Arc<IpfsIo>, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "ipfs-{label}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir(&dir).unwrap();
    let mut io = ipfs();
    Arc::get_mut(&mut io).unwrap().default_fs_path = Some(dir.clone());
    (io, dir)
}

#[tokio::test]
async fn cache_writer_skips_a_stale_staging_file() {
    let (io, dir) = cache_fixture("stale-staging");
    let stale = dir.join(format!("asset.part-{}-0", std::process::id()));
    std::fs::write(&stale, b"other writer").unwrap();
    io.cache_bytes("asset", b"verified").await.unwrap();
    assert_eq!(std::fs::read(dir.join("asset")).unwrap(), b"verified");
    assert_eq!(std::fs::read(&stale).unwrap(), b"other writer");
    std::fs::remove_file(dir.join("asset")).unwrap();
    std::fs::remove_file(stale).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[tokio::test]
async fn failed_cache_publish_removes_its_staging_file() {
    let (io, dir) = cache_fixture("failed-publish");
    let destination = dir.join("blocked");
    std::fs::create_dir(&destination).unwrap();
    assert!(io.cache_bytes("blocked", b"bytes").await.is_err());
    std::fs::remove_dir(destination).unwrap();
    // Reject a left-over staging file even when rename failed.
    std::fs::remove_dir(dir).unwrap();
}

#[tokio::test]
async fn concurrent_writes_to_one_cache_key_publish_complete_files() {
    let (io, dir) = cache_fixture("concurrent-staging");
    let first = vec![1; 65536];
    let second = vec![2; 65536];
    let (a, b) = tokio::join!(
        io.cache_bytes("shared", &first),
        io.cache_bytes("shared", &second)
    );
    a.unwrap();
    b.unwrap();
    let cached = std::fs::read(dir.join("shared")).unwrap();
    assert!(cached == first || cached == second);
    std::fs::remove_file(dir.join("shared")).unwrap();
    // Every writer cleaned up its staging file.
    std::fs::remove_dir(dir).unwrap();
}

#[tokio::test]
async fn shared_downloads_keep_arrival_order_when_workers_poll_in_reverse() {
    use std::future::{poll_fn, Future};
    use std::task::Poll;

    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let share = |name: &str| {
            io.share_download(
                CacheKey::Url(name.into()),
                1,
                name.into(),
                server.url(name),
                Some("scene".into()),
            )
        };
        let (_first_reader, first) = share("first");
        let (_second_reader, second) = share("second");
        let mut second = Box::pin(second.unwrap());
        poll_fn(|cx| {
            assert!(second.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        tokio::join!(first.unwrap(), second, async {
            server.reply("first", OK).await;
            server.reply("second", OK).await;
        });
    })
    .await
    .expect("shared downloads did not finish in FIFO order");
}

#[test]
fn only_a_url_download_leaves_the_browser_cache_out() {
    let face = "https://profile-images.example/entities/bafy/face.png";
    let url_key = IpfsPath::new_from_url(face, "png")
        .cache_key(&IpfsContext::default())
        .expect("a url read has a key");
    assert!(matches!(url_key, CacheKey::Url(_)));
    assert!(skips_browser_cache(Some(&url_key)));
    // the browser's cache is the only one a read without a key has on web
    assert!(!skips_browser_cache(None));
    assert!(!skips_browser_cache(Some(&CacheKey::Content(
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi".to_owned()
    ))));
}

fn status_only(status: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").into_bytes()
}

/// A content download keyed by `key`, run to its failure.
async fn fail_shared(
    io: &Arc<IpfsIo>,
    server: &Server,
    path: &str,
    key: CacheKey,
    status: &str,
) -> AssetReaderError {
    let (reader, task) = io.share_download(key, 1, path.into(), server.url(path), None);
    IoTaskPool::get().spawn_compat(task.unwrap()).detach();
    server.reply(path, &status_only(status)).await;
    let mut result = reader.result();
    let result = result
        .wait_for(Option::is_some)
        .await
        .unwrap()
        .clone()
        .unwrap();
    result.err().expect("the download failed")
}

#[tokio::test]
async fn a_content_hash_that_answers_a_client_error_is_remembered_for_the_session() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let later = Instant::now() + Duration::from_secs(3600);
        for (path, status, code) in [
            ("missing", "404 Not Found", 404),
            ("gone", "410 Gone", 410),
            ("bad", "400 Bad Request", 400),
        ] {
            let key = CacheKey::Content(format!("bafk{path}"));
            let error = fail_shared(&io, &server, path, key, status).await;
            assert!(error.to_string().contains(&code.to_string()), "{error}");
            let repeat =
                io.failed_remotes
                    .lock_ignore_poison()
                    .repeat(&server.url(path), later, true);
            assert_eq!(
                repeat,
                Some(Repeat::Session(
                    reqwest::StatusCode::from_u16(code).unwrap()
                )),
                "{path}"
            );
        }
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 3);
    })
    .await
    .expect("definitive failures were not remembered");
}

#[tokio::test]
async fn transient_and_url_keyed_failures_keep_the_retry_window() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let mut urls = Vec::new();
        for (path, status) in [
            ("timeout", "408 Request Timeout"),
            ("busy", "429 Too Many Requests"),
            ("forbidden", "403 Forbidden"),
        ] {
            let key = CacheKey::Content(format!("bafk{path}"));
            fail_shared(&io, &server, path, key, status).await;
            urls.push(server.url(path));
        }
        fail_shared(
            &io,
            &server,
            "missing-url",
            CacheKey::Url("missing-url".into()),
            "404 Not Found",
        )
        .await;
        urls.push(server.url("missing-url"));
        let uncached = asset(&io, &server, "uncached", None);
        server
            .reply("uncached", &status_only("404 Not Found"))
            .await;
        assert!(uncached.await.unwrap().is_err());
        urls.push(server.url("uncached"));

        let mut failed = io.failed_remotes.lock_ignore_poison();
        for url in &urls {
            assert_eq!(
                failed.repeat(url, Instant::now(), false),
                Some(Repeat::Recent),
                "{url}"
            );
            assert_eq!(
                failed.repeat(url, Instant::now() + Duration::from_secs(11), false),
                None,
                "{url}"
            );
        }
        assert_eq!(failed.session_len(), 0);
        drop(failed);
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 5);
    })
    .await
    .expect("transient failures were not kept for the retry window");
}

const SCENE: &str = "bafkreiscene";
const MISSING: &str = "bafkreimissing";

/// A realm on `server` with one scene whose `missing.png` is [`MISSING`]; returns its path.
async fn loopback_realm(io: &Arc<IpfsIo>, server: &Server) -> PathBuf {
    let about = ServerAbout {
        content: Some(EndpointConfig {
            healthy: true,
            public_url: format!("http://{}", server.0.local_addr().unwrap()),
        }),
        ..Default::default()
    };
    {
        let mut context = io.context.write().await;
        context.about = Some(about.clone());
        context.entities.insert(
            SCENE.to_owned(),
            IpfsEntity {
                collection: ContentMap::new_single("missing.png".to_owned(), MISSING.to_owned()),
                metadata: None,
            },
        );
    }
    io.realm_config_sender.send_replace(Some(RealmConfig {
        about_url: String::new(),
        address: String::new(),
        about,
        connected: true,
        secret: None,
        spawn_parcel: None,
    }));
    PathBuf::from(&IpfsPath::new(IpfsType::new_content_file(
        SCENE.to_owned(),
        "missing.png".to_owned(),
    )))
}

/// One read of the missing file, answered by `server` with a 404.
async fn read_missing(
    io: &Arc<IpfsIo>,
    server: &Server,
    path: &Path,
) -> Result<(), AssetReaderError> {
    let request = format!("contents/{MISSING}");
    let not_found = status_only("404 Not Found");
    let (read, ()) = tokio::join!(
        async { io.read(path).await.map(|_| ()) },
        server.reply(&request, &not_found)
    );
    read
}

#[tokio::test]
async fn a_preview_client_asks_again_for_a_missing_file_at_once() {
    timeout(LIMIT, async {
        let mut io = ipfs();
        Arc::get_mut(&mut io).unwrap().is_preview = true;
        let server = Server::start().await;
        let path = loopback_realm(&io, &server).await;
        for _ in 0..2 {
            assert!(read_missing(&io, &server, &path).await.is_err());
        }
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 2);
        assert_eq!(io.failed_remotes.lock_ignore_poison().session_len(), 0);
    })
    .await
    .expect("preview did not ask again");
}

#[tokio::test]
async fn a_preview_client_does_not_keep_a_content_failure_for_the_session() {
    timeout(LIMIT, async {
        let mut io = ipfs();
        Arc::get_mut(&mut io).unwrap().is_preview = true;
        let server = Server::start().await;
        let key = CacheKey::Content("bafkmissing".into());
        fail_shared(&io, &server, "missing", key, "404 Not Found").await;
        let mut failed = io.failed_remotes.lock_ignore_poison();
        assert_eq!(failed.session_len(), 0);
        assert_eq!(
            failed.repeat(&server.url("missing"), Instant::now(), false),
            Some(Repeat::Recent)
        );
    })
    .await
    .expect("preview kept a session failure");
}

fn seed_session_404(io: &Arc<IpfsIo>, server: &Server) {
    seed_session_404_at(io, server, Instant::now());
}

fn seed_session_404_at(io: &Arc<IpfsIo>, server: &Server, at: Instant) {
    let url = format!(
        "http://{}/contents/{MISSING}",
        server.0.local_addr().unwrap()
    );
    io.failed_remotes
        .lock_ignore_poison()
        .record(url, Some(reqwest::StatusCode::NOT_FOUND), at);
}

#[tokio::test]
async fn a_session_failure_is_answered_by_read_without_a_request() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let path = loopback_realm(&io, &server).await;
        seed_session_404(&io, &server);
        // a loopback read has no content key, so the entry answers it only within the retry window
        let error = io.read(&path).await.map(|_| ()).unwrap_err();
        assert!(
            error.to_string().contains("repeat request for failed"),
            "{error}"
        );
        assert!(timeout(Duration::from_millis(200), server.0.accept())
            .await
            .is_err());
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 0);
    })
    .await
    .expect("a session failure was not answered from memory");
}

#[tokio::test]
async fn a_session_failure_answers_only_content_reads() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let path = loopback_realm(&io, &server).await;
        let long_ago = Instant::now().checked_sub(Duration::from_secs(11)).unwrap();
        seed_session_404_at(&io, &server, long_ago);
        // a loopback read has no content key, so the entry is not its answer
        assert!(read_missing(&io, &server, &path).await.is_err());
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 1);
        let url = format!(
            "http://{}/contents/{MISSING}",
            server.0.local_addr().unwrap()
        );
        assert_eq!(
            io.failed_remotes
                .lock_ignore_poison()
                .repeat(&url, Instant::now(), true),
            Some(Repeat::Session(reqwest::StatusCode::NOT_FOUND))
        );
    })
    .await
    .expect("a session failure answered a read that is not a content read");
}

#[tokio::test]
async fn a_successful_download_clears_a_failure_of_its_url() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let url = server.url("found");
        io.failed_remotes.lock_ignore_poison().record(
            url.clone(),
            Some(reqwest::StatusCode::NOT_FOUND),
            Instant::now(),
        );
        let download = asset(&io, &server, "found", None);
        server.reply("found", OK).await;
        assert!(download.await.unwrap().is_ok());
        let mut failed = io.failed_remotes.lock_ignore_poison();
        assert_eq!(failed.repeat(&url, Instant::now(), true), None);
        assert_eq!(failed.session_len(), 0);
    })
    .await
    .expect("a success did not clear the failure");
}

#[tokio::test]
async fn a_preview_client_ignores_a_session_failure() {
    timeout(LIMIT, async {
        let mut io = ipfs();
        Arc::get_mut(&mut io).unwrap().is_preview = true;
        let server = Server::start().await;
        let path = loopback_realm(&io, &server).await;
        seed_session_404(&io, &server);
        assert!(read_missing(&io, &server, &path).await.is_err());
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 1);
    })
    .await
    .expect("preview did not ask again");
}

#[tokio::test]
async fn a_loopback_404_is_answered_from_memory_only_within_the_retry_window() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let path = loopback_realm(&io, &server).await;
        assert!(read_missing(&io, &server, &path).await.is_err());
        let second = io.read(&path).await.map(|_| ()).unwrap_err();
        assert!(
            second.to_string().contains("repeat request for failed"),
            "{second}"
        );
        assert!(timeout(Duration::from_millis(200), server.0.accept())
            .await
            .is_err());
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 1);
        let url = format!(
            "http://{}/contents/{MISSING}",
            server.0.local_addr().unwrap()
        );
        assert_eq!(
            io.failed_remotes.lock_ignore_poison().repeat(
                &url,
                Instant::now() + Duration::from_secs(11),
                false
            ),
            None
        );
    })
    .await
    .expect("loopback failure was not answered from memory");
}

#[tokio::test]
async fn a_poisoned_failure_memory_keeps_answering() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let path = loopback_realm(&io, &server).await;
        let poisoner = std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let _held = io.failed_remotes.lock_ignore_poison();
                    panic!("poison the failure memory");
                })
                .join()
        });
        assert!(poisoner.is_err());
        assert!(io.failed_remotes.is_poisoned());
        assert!(read_missing(&io, &server, &path).await.is_err());
        let second = io.read(&path).await.map(|_| ()).unwrap_err();
        assert!(
            second.to_string().contains("repeat request for failed"),
            "{second}"
        );
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 1);
    })
    .await
    .expect("a poisoned failure memory stopped answering");
}

/// One shared download of `path` keyed by `key`, answered with [`OK`] (the byte `x`).
async fn download_x(
    io: &Arc<IpfsIo>,
    server: &Server,
    path: &str,
    key: CacheKey,
) -> Result<SharedBytes, AssetReaderError> {
    let (reader, task) = io.share_download(key, 1, path.into(), server.url(path), None);
    IoTaskPool::get().spawn_compat(task.unwrap()).detach();
    server.reply(path, OK).await;
    let mut result = reader.result();
    let result = result.wait_for(Option::is_some).await.unwrap().clone();
    result.unwrap()
}

#[tokio::test]
async fn a_download_that_does_not_match_its_hash_fails_and_is_not_cached() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("hash-mismatch");
        let server = Server::start().await;
        let hash = crate::content_hash::raw_cid(b"y");
        let error = download_x(&io, &server, "other", CacheKey::Content(hash.clone()))
            .await
            .err()
            .expect("bytes that are not the hash's fail the read");
        assert!(error.to_string().contains("does not hash to"), "{error}");
        assert!(!dir.join(&hash).exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("the mismatched download did not finish");
}

#[tokio::test]
async fn a_hash_mismatch_is_asked_for_again_after_the_retry_window() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;
        let url = server.url("flaky");
        let wrong = CacheKey::Content(crate::content_hash::raw_cid(b"y"));
        assert!(download_x(&io, &server, "flaky", wrong).await.is_err());
        {
            let mut failed = io.failed_remotes.lock_ignore_poison();
            assert_eq!(
                failed.repeat(&url, Instant::now(), true),
                Some(Repeat::Recent)
            );
            assert_eq!(
                failed.repeat(&url, Instant::now() + Duration::from_secs(11), true),
                None
            );
            assert_eq!(failed.session_len(), 0);
        }
        // the next download of the url, answered with the right bytes, is read
        let right = CacheKey::Content(crate::content_hash::raw_cid(b"x"));
        let bytes = download_x(&io, &server, "flaky", right).await.unwrap();
        assert_eq!(bytes.as_ref(), b"x");
        assert_eq!(io.request_metrics.attempts.load(Ordering::Relaxed), 2);
    })
    .await
    .expect("a hash mismatch was not retried");
}

#[tokio::test]
async fn a_download_that_matches_its_hash_is_read_and_cached() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("hash-match");
        let server = Server::start().await;
        let hash = crate::content_hash::raw_cid(b"x");
        let bytes = download_x(&io, &server, "same", CacheKey::Content(hash.clone()))
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), b"x");
        io.flush_cache_writes().await;
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"x");
        std::fs::remove_file(dir.join(&hash)).unwrap();
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("the matching download did not finish");
}

#[tokio::test]
async fn a_name_the_hash_check_cannot_verify_is_read_and_not_cached() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("hash-unknown");
        let server = Server::start().await;
        // not a hash `content_hash` computes: a realm's own name, a cid of another codec or hash
        let short_qm = "Qm".to_owned() + &crate::content_hash::raw_cid(b"y")[2..20];
        let blake3 = "bafkr4i".to_owned() + &crate::content_hash::raw_cid(b"y")[7..];
        for name in ["realm-file-1".to_owned(), short_qm, blake3] {
            let key = CacheKey::Content(name.clone());
            let bytes = download_x(&io, &server, &name, key).await.unwrap();
            assert_eq!(bytes.as_ref(), b"x", "{name}");
        }
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(io.failed_remotes.lock_ignore_poison().session_len(), 0);
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("an unverifiable download did not finish");
}

#[tokio::test]
async fn download_delivers_verified_bytes_while_background_cache_write_is_blocked() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-nonblocking");
        Arc::get_mut(&mut io).unwrap().cache_writer =
            BackgroundCacheWriter::with_limits(1, 8, 1024);
        let blocker = io
            .cache_writer
            .concurrency_semaphore()
            .acquire_owned()
            .await
            .unwrap();

        let server = Server::start().await;
        let hash = crate::content_hash::raw_cid(b"x");
        let key = CacheKey::Content(hash.clone());
        let bytes = download_x(&io, &server, "same", key.clone()).await.unwrap();
        assert_eq!(bytes.as_ref(), b"x");
        // Disk file is not published yet while the single writer permit is held,
        // yet immediate reads still hit the pending entry in memory.
        assert!(!dir.join(&hash).exists());
        assert!(io.is_cached(&hash));
        assert_eq!(
            io.read_disk_cache(&key).await.unwrap().as_deref(),
            Some(&b"x"[..])
        );

        drop(blocker);
        io.flush_cache_writes().await;
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"x");
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_file(dir.join(&hash)).unwrap();
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("download stalled on blocked background cache write");
}

#[tokio::test]
async fn background_cache_writer_bounds_pending_jobs_and_retained_bytes() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-bounds");
        Arc::get_mut(&mut io).unwrap().cache_writer = BackgroundCacheWriter::with_limits(1, 2, 10);
        let blocker = io
            .cache_writer
            .concurrency_semaphore()
            .acquire_owned()
            .await
            .unwrap();

        // Single payload larger than the byte budget is skipped without reserving capacity.
        let oversized = SharedBytes(Arc::new(vec![b'L'; 11]));
        io.schedule_cache_write(
            &CacheKey::Url("oversized".into()),
            oversized,
            "http://example/oversized",
        );
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));

        // Fill byte and job budgets with two 5-byte writes.
        io.schedule_cache_write(
            &CacheKey::Url("first".into()),
            SharedBytes(Arc::new(b"12345".to_vec())),
            "http://example/first",
        );
        io.schedule_cache_write(
            &CacheKey::Url("second".into()),
            SharedBytes(Arc::new(b"67890".to_vec())),
            "http://example/second",
        );
        assert_eq!(io.cache_writer.pending_stats(), (2, 10));

        // Additional write when saturated is skipped cleanly.
        io.schedule_cache_write(
            &CacheKey::Url("dropped".into()),
            SharedBytes(Arc::new(b"z".to_vec())),
            "http://example/dropped",
        );
        assert_eq!(io.cache_writer.pending_stats(), (2, 10));

        drop(blocker);
        io.flush_cache_writes().await;
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        assert_eq!(std::fs::read(dir.join("first")).unwrap(), b"12345");
        assert_eq!(std::fs::read(dir.join("second")).unwrap(), b"67890");
        assert!(!dir.join("oversized").exists());
        assert!(!dir.join("dropped").exists());

        // After draining, capacity is restored for new writes.
        io.schedule_cache_write(
            &CacheKey::Url("after".into()),
            SharedBytes(Arc::new(b"ok".to_vec())),
            "http://example/after",
        );
        io.flush_cache_writes().await;
        assert_eq!(std::fs::read(dir.join("after")).unwrap(), b"ok");
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("bounded cache writer did not drain");
}

#[tokio::test]
async fn forgetting_a_pending_cache_key_prevents_stale_background_publish() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-forget");
        Arc::get_mut(&mut io).unwrap().cache_writer =
            BackgroundCacheWriter::with_limits(1, 8, 1024);
        let blocker = io
            .cache_writer
            .concurrency_semaphore()
            .acquire_owned()
            .await
            .unwrap();

        let key = CacheKey::Url("bad-url".into());
        io.schedule_cache_write(
            &key,
            SharedBytes(Arc::new(b"corrupt".to_vec())),
            "http://example/bad",
        );
        assert!(io.is_cached(key.name()));
        assert!(io.forget_disk_cache(&key).await.unwrap());
        assert!(!io.is_cached(key.name()));
        assert!(io.read_disk_cache(&key).await.unwrap().is_none());

        drop(blocker);
        io.flush_cache_writes().await;
        assert!(!dir.join(key.name()).exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("forgotten pending write was not cancelled");
}

#[tokio::test]
async fn overlapping_url_writes_keep_newest_and_content_writes_deduplicate() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-overlap");
        Arc::get_mut(&mut io).unwrap().cache_writer =
            BackgroundCacheWriter::with_limits(1, 8, 1024);
        let blocker = io
            .cache_writer
            .concurrency_semaphore()
            .acquire_owned()
            .await
            .unwrap();

        let url_key = CacheKey::Url("mutable".into());
        io.schedule_cache_write(
            &url_key,
            SharedBytes(Arc::new(b"older".to_vec())),
            "http://example/mutable",
        );
        io.schedule_cache_write(
            &url_key,
            SharedBytes(Arc::new(b"newer".to_vec())),
            "http://example/mutable",
        );
        assert_eq!(
            io.read_disk_cache(&url_key).await.unwrap().as_deref(),
            Some(&b"newer"[..])
        );

        let hash = crate::content_hash::raw_cid(b"same");
        let content_key = CacheKey::Content(hash.clone());
        io.schedule_cache_write(
            &content_key,
            SharedBytes(Arc::new(b"same".to_vec())),
            "http://example/content",
        );
        let stats_before_dup = io.cache_writer.pending_stats();
        io.schedule_cache_write(
            &content_key,
            SharedBytes(Arc::new(b"same".to_vec())),
            "http://example/content",
        );
        assert_eq!(io.cache_writer.pending_stats(), stats_before_dup);

        drop(blocker);
        io.flush_cache_writes().await;
        assert_eq!(std::fs::read(dir.join("mutable")).unwrap(), b"newer");
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"same");
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("overlapping background cache writes did not settle");
}

#[tokio::test]
async fn in_flight_amortized_cleanup_bounds_dead_entries_and_scales_threshold() {
    timeout(LIMIT, async {
        let io = ipfs();
        let server = Server::start().await;

        // Dropping unpolled tasks leaves dead weak entries until the threshold triggers a prune.
        for i in 0..IN_FLIGHT_PRUNE_MIN_ENTRIES {
            let name = format!("dead-{i}");
            let (reader, task) = io.share_download(
                CacheKey::Url(name.clone()),
                1,
                name.clone().into(),
                server.url(&name),
                None,
            );
            drop(task);
            drop(reader);
        }
        assert_eq!(
            io.in_flight.lock_ignore_poison().len(),
            IN_FLIGHT_PRUNE_MIN_ENTRIES
        );

        // Next insert sweeps all dead entries and keeps only the new live entry.
        let (live_reader, live_task) = io.share_download(
            CacheKey::Url("live".into()),
            1,
            "live".into(),
            server.url("live"),
            None,
        );
        assert_eq!(io.in_flight.lock_ignore_poison().len(), 1);
        assert_eq!(
            io.in_flight.lock_ignore_poison().next_prune_len(),
            IN_FLIGHT_PRUNE_MIN_ENTRIES
        );
        drop(live_task);
        drop(live_reader);

        // With many live concurrent downloads, the threshold grows to avoid repeated full scans,
        // and shrinks back once entries self-remove on completion/cancellation.
        let blocker = io.request_slots.try_acquire().unwrap();
        let live_count = IN_FLIGHT_PRUNE_MIN_ENTRIES + 20;
        let mut readers = Vec::with_capacity(live_count);
        for i in 0..live_count {
            let name = format!("active-{i}");
            readers.push(shared(&io, &server, &name, "scene"));
        }
        assert!(io.in_flight.lock_ignore_poison().next_prune_len() > IN_FLIGHT_PRUNE_MIN_ENTRIES);

        drop(readers);
        until(|| io.in_flight.lock_ignore_poison().is_empty()).await;
        assert_eq!(
            io.in_flight.lock_ignore_poison().next_prune_len(),
            IN_FLIGHT_PRUNE_MIN_ENTRIES
        );
        drop(blocker);
    })
    .await
    .expect("amortized in_flight cleanup test did not finish");
}

#[tokio::test]
async fn eviction_racing_with_post_sync_background_publish_leaves_no_stale_file() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-evict-race");
        Arc::get_mut(&mut io).unwrap().cache_writer =
            BackgroundCacheWriter::with_limits(2, 8, 1024);

        let synced = Arc::new(Semaphore::new(0));
        let resume = Arc::new(Semaphore::new(0));
        {
            let synced = synced.clone();
            let resume = resume.clone();
            io.cache_writer
                .set_before_commit_hook(Some(Box::new(move |key, _gen| {
                    if key == "evict-race" {
                        let synced = synced.clone();
                        let resume = resume.clone();
                        Some(Box::pin(async move {
                            synced.add_permits(1);
                            resume.acquire().await.unwrap().forget();
                        }))
                    } else {
                        None
                    }
                })));
        }

        let key = CacheKey::Url("evict-race".into());
        io.schedule_cache_write(
            &key,
            SharedBytes(Arc::new(b"stale".to_vec())),
            "http://example/evict-race",
        );

        // Wait until the background writer has finished `write_all` + `sync_all` and paused
        // immediately before acquiring the per-key commit lock.
        synced.acquire().await.unwrap().forget();

        // Evict while the synced staging file is waiting to rename.
        assert!(io.forget_disk_cache(&key).await.unwrap());
        resume.add_permits(1);
        io.flush_cache_writes().await;
        io.cache_writer.set_before_commit_hook(None);

        assert!(!dir.join("evict-race").exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("post-sync eviction race test did not finish");
}

#[tokio::test]
async fn older_writer_finishing_sync_after_newer_publish_cannot_overwrite_newer_bytes() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-order-race");
        Arc::get_mut(&mut io).unwrap().cache_writer =
            BackgroundCacheWriter::with_limits(2, 8, 1024);

        let older_synced = Arc::new(Semaphore::new(0));
        let release_older = Arc::new(Semaphore::new(0));
        {
            let older_synced = older_synced.clone();
            let release_older = release_older.clone();
            io.cache_writer
                .set_before_commit_hook(Some(Box::new(move |key, generation| {
                    if key == "order-race" && generation == Some(1) {
                        let older_synced = older_synced.clone();
                        let release_older = release_older.clone();
                        Some(Box::pin(async move {
                            older_synced.add_permits(1);
                            release_older.acquire().await.unwrap().forget();
                        }))
                    } else {
                        None
                    }
                })));
        }

        let key = CacheKey::Url("order-race".into());
        io.schedule_cache_write(
            &key,
            SharedBytes(Arc::new(b"older".to_vec())),
            "http://example/order-race",
        );
        // Generation 1 pauses right after `sync_all`, before acquiring the commit lock.
        older_synced.acquire().await.unwrap().forget();

        // Generation 2 runs to completion and publishes `b"newer"` while generation 1 is paused.
        io.schedule_cache_write(
            &key,
            SharedBytes(Arc::new(b"newer".to_vec())),
            "http://example/order-race",
        );
        until(|| dir.join("order-race").exists()).await;
        assert_eq!(std::fs::read(dir.join("order-race")).unwrap(), b"newer");

        // Now allow generation 1 to reach the commit lock; it must see it is stale and clean up
        // its staging file without overwriting `b"newer"`.
        release_older.add_permits(1);
        io.flush_cache_writes().await;
        io.cache_writer.set_before_commit_hook(None);

        assert_eq!(std::fs::read(dir.join("order-race")).unwrap(), b"newer");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("overlapping publish ordering test did not finish");
}

#[tokio::test]
async fn completed_newer_generation_releases_retained_bytes_while_older_generation_is_paused() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-byte-accounting");
        // Budget fits generation 1 (5 bytes) + generation 2 (13 bytes) exactly.
        Arc::get_mut(&mut io).unwrap().cache_writer = BackgroundCacheWriter::with_limits(2, 8, 18);

        let older_paused = Arc::new(Semaphore::new(0));
        let release_older = Arc::new(Semaphore::new(0));
        {
            let older_paused = older_paused.clone();
            let release_older = release_older.clone();
            io.cache_writer
                .set_before_commit_hook(Some(Box::new(move |key, generation| {
                    if key == "accounting" && generation == Some(1) {
                        let older_paused = older_paused.clone();
                        let release_older = release_older.clone();
                        Some(Box::pin(async move {
                            older_paused.add_permits(1);
                            release_older.acquire().await.unwrap().forget();
                        }))
                    } else {
                        None
                    }
                })));
        }

        let key = CacheKey::Url("accounting".into());
        io.schedule_cache_write(
            &key,
            SharedBytes(Arc::new(b"older".to_vec())),
            "http://example/accounting",
        );
        older_paused.acquire().await.unwrap().forget();

        // Generation 2 supersedes generation 1 and completes while generation 1 remains paused.
        io.schedule_cache_write(
            &key,
            SharedBytes(Arc::new(b"newer-payload".to_vec())),
            "http://example/accounting",
        );
        until(|| io.cache_writer.pending_stats().0 == 1).await;

        // Only the paused older job remains accounted for, and the completed generation's
        // retained buffer has been cleared from the pending table.
        assert_eq!(io.cache_writer.pending_stats(), (1, 5));
        assert!(io.cache_writer.pending_bytes("accounting").is_none());
        assert!(!io.cache_writer.has_pending("accounting"));
        assert_eq!(
            io.read_disk_cache(&key).await.unwrap().as_deref(),
            Some(b"newer-payload".as_slice())
        );

        // Admission can now reuse the freed 13-byte quota without overcommitting memory.
        let other_key = CacheKey::Url("other".into());
        io.schedule_cache_write(
            &other_key,
            SharedBytes(Arc::new(b"thirteenbytes".to_vec())),
            "http://example/other",
        );
        until(|| dir.join("other").exists()).await;
        assert_eq!(std::fs::read(dir.join("other")).unwrap(), b"thirteenbytes");

        release_older.add_permits(1);
        io.flush_cache_writes().await;
        io.cache_writer.set_before_commit_hook(None);

        assert_eq!(
            std::fs::read(dir.join("accounting")).unwrap(),
            b"newer-payload"
        );
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("retained byte accounting test did not finish");
}

#[tokio::test]
async fn cancelled_eviction_keeps_commit_lock_until_unlink_finishes_preserving_fresh_publish() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-cancel-evict");
        Arc::get_mut(&mut io).unwrap().cache_writer =
            BackgroundCacheWriter::with_limits(2, 8, 1024);

        let key = CacheKey::Url("evict-cancel".into());
        std::fs::write(dir.join("evict-cancel"), b"stale").unwrap();

        let unlink_entered = Arc::new(Semaphore::new(0));
        let release_unlink = Arc::new(Semaphore::new(0));
        {
            let unlink_entered = unlink_entered.clone();
            let release_unlink = release_unlink.clone();
            io.cache_writer
                .set_before_forget_unlink_hook(Some(Box::new(move |path| {
                    if path.file_name().and_then(|n| n.to_str()) == Some("evict-cancel") {
                        let unlink_entered = unlink_entered.clone();
                        let release_unlink = release_unlink.clone();
                        Some(Box::pin(async move {
                            unlink_entered.add_permits(1);
                            release_unlink.acquire().await.unwrap().forget();
                        }))
                    } else {
                        None
                    }
                })));
        }

        let publish_synced = Arc::new(Semaphore::new(0));
        {
            let publish_synced = publish_synced.clone();
            io.cache_writer
                .set_before_commit_hook(Some(Box::new(move |k, _gen| {
                    if k == "evict-cancel" {
                        let publish_synced = publish_synced.clone();
                        Some(Box::pin(async move {
                            publish_synced.add_permits(1);
                        }))
                    } else {
                        None
                    }
                })));
        }

        // Start eviction, wait until the non-cancellable unlink task owns the commit guard, then
        // drop the caller's future before the unlink runs.
        let forget_task = tokio::spawn({
            let io = io.clone();
            let key = key.clone();
            async move { io.forget_disk_cache(&key).await }
        });
        unlink_entered.acquire().await.unwrap().forget();
        forget_task.abort();
        let _ = forget_task.await;

        // Schedule a fresh publish for the same key while the cancelled unlink is still pending.
        io.schedule_cache_write(
            &key,
            SharedBytes(Arc::new(b"fresh".to_vec())),
            "http://example/evict-cancel",
        );
        publish_synced.acquire().await.unwrap().forget();

        // While the cancelled unlink has not finished, it must still hold the commit lock so the
        // fresh write cannot rename ahead of it and then get unlinked.
        assert_eq!(std::fs::read(dir.join("evict-cancel")).unwrap(), b"stale");

        release_unlink.add_permits(1);
        io.flush_cache_writes().await;
        io.cache_writer.set_before_forget_unlink_hook(None);
        io.cache_writer.set_before_commit_hook(None);

        assert_eq!(std::fs::read(dir.join("evict-cancel")).unwrap(), b"fresh");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("cancelled eviction interleaving test did not finish");
}

#[tokio::test]
async fn trim_cache_does_not_block_on_stalled_background_writer_and_prevents_post_trim_publish() {
    timeout(LIMIT, async {
        let (mut io, dir) = cache_fixture("bg-trim-nonblocking");
        Arc::get_mut(&mut io).unwrap().cache_writer =
            BackgroundCacheWriter::with_limits(1, 8, 1024);

        // Existing cached file larger than the trim budget.
        std::fs::write(dir.join("existing"), b"0123456789").unwrap();

        let active_paused = Arc::new(Semaphore::new(0));
        let release_active = Arc::new(Semaphore::new(0));
        {
            let active_paused = active_paused.clone();
            let release_active = release_active.clone();
            io.cache_writer
                .set_before_commit_hook(Some(Box::new(move |key, generation| {
                    if key == "paused-fill" && generation.is_some() {
                        let active_paused = active_paused.clone();
                        let release_active = release_active.clone();
                        Some(Box::pin(async move {
                            active_paused.add_permits(1);
                            release_active.acquire().await.unwrap().forget();
                        }))
                    } else {
                        None
                    }
                })));
        }

        // First write occupies the single I/O permit and pauses before `trim_lock.read()`,
        // modeling a writer stalled in staging/`sync_all`; second write sits queued behind it.
        io.schedule_cache_write(
            &CacheKey::Url("paused-fill".into()),
            SharedBytes(Arc::new(b"active-bytes".to_vec())),
            "http://example/paused-fill",
        );
        active_paused.acquire().await.unwrap().forget();
        io.schedule_cache_write(
            &CacheKey::Url("queued-fill".into()),
            SharedBytes(Arc::new(b"queued-bytes".to_vec())),
            "http://example/queued-fill",
        );

        // `trim_cache` must return immediately while the stalled background writer is still paused.
        tokio::task::spawn_blocking({
            let io = io.clone();
            move || io.trim_cache(5)
        })
        .await
        .unwrap();

        assert!(io.cache_writer.is_closed());
        // The queued job aborts once the semaphore closes, leaving only the paused writer live.
        until(|| io.cache_writer.pending_stats().0 == 1).await;
        assert!(!dir.join("existing").exists());
        assert!(!dir.join("paused-fill").exists());
        assert!(!dir.join("queued-fill").exists());
        // Only the paused writer's `.part-*` staging file remains on disk before it resumes.
        let remaining: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(remaining.len(), 1);
        assert!(remaining[0].starts_with("paused-fill.part-"));

        // Release the stalled writer; it must see the closed gate under `trim_lock.read()`, skip
        // renaming, and remove its `.part-*` staging file.
        release_active.add_permits(1);
        io.flush_cache_writes().await;
        io.cache_writer.set_before_commit_hook(None);

        assert!(!dir.join("paused-fill").exists());
        assert!(!dir.join("queued-fill").exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));

        // No new background writes are accepted or renamed after trim completes.
        io.schedule_cache_write(
            &CacheKey::Url("after-trim".into()),
            SharedBytes(Arc::new(b"late-bytes".to_vec())),
            "http://example/after-trim",
        );
        assert_eq!(io.cache_writer.pending_stats(), (0, 0));
        assert!(!dir.join("after-trim").exists());
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("stalled background writer vs trim_cache test did not finish");
}

#[tokio::test]
async fn direct_cache_bytes_overlapping_trim_cache_does_not_publish_after_trim() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("direct-trim-race");

        // Existing cached file larger than the trim budget.
        std::fs::write(dir.join("existing"), b"0123456789").unwrap();

        let direct_paused = Arc::new(Semaphore::new(0));
        let release_direct = Arc::new(Semaphore::new(0));
        {
            let direct_paused = direct_paused.clone();
            let release_direct = release_direct.clone();
            io.cache_writer
                .set_before_commit_hook(Some(Box::new(move |key, generation| {
                    if key == "direct-fill" && generation.is_none() {
                        let direct_paused = direct_paused.clone();
                        let release_direct = release_direct.clone();
                        Some(Box::pin(async move {
                            direct_paused.add_permits(1);
                            release_direct.acquire().await.unwrap().forget();
                        }))
                    } else {
                        None
                    }
                })));
        }

        let direct_task = tokio::spawn({
            let io = io.clone();
            async move { io.cache_bytes("direct-fill", b"direct-bytes").await }
        });

        // Wait until direct `cache_bytes` finished `write_all` + `sync_all` and paused right
        // before `trim_lock.read()`.
        direct_paused.acquire().await.unwrap().forget();

        // `trim_cache` must finish immediately while the direct writer is paused before rename.
        tokio::task::spawn_blocking({
            let io = io.clone();
            move || io.trim_cache(5)
        })
        .await
        .unwrap();

        assert!(!dir.join("existing").exists());
        assert!(!dir.join("direct-fill").exists());
        let remaining: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(remaining.len(), 1);
        assert!(remaining[0].starts_with("direct-fill.part-"));

        // Release direct `cache_bytes`; it must see the closed gate under `trim_lock.read()`,
        // skip renaming into the trimmed directory, and delete its `.part-*` staging file.
        release_direct.add_permits(1);
        direct_task.await.unwrap().unwrap();
        io.cache_writer.set_before_commit_hook(None);

        assert!(!dir.join("direct-fill").exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);

        // Subsequent direct `cache_bytes` calls after trim are skipped cleanly.
        io.cache_bytes("after-trim-direct", b"late-bytes")
            .await
            .unwrap();
        assert!(!dir.join("after-trim-direct").exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("direct cache_bytes vs trim_cache test did not finish");
}
