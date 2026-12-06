use super::*;
use crate::download::tests::{cache_fixture, download_x, until, Server, LIMIT};
use tokio::time::timeout;

/// Waits until the background cache writer has no job left.
pub(crate) async fn flush_cache_writes(io: &IpfsIo) {
    until(|| io.cache_writer.stats().pending_jobs == 0).await;
}

/// Takes `permits` of the background writer's disk permits. With all of them held, its jobs wait
/// before they stage a file.
async fn hold_cache_io(io: &IpfsIo, permits: usize) -> tokio::sync::SemaphorePermit<'_> {
    let semaphore = &io.cache_writer.concurrency;
    semaphore.acquire_many(permits as u32).await.unwrap()
}

/// Fills the job bound of the background writer but for `room` jobs, with one-byte writes under
/// the keys `filler-N`. The caller holds every disk permit, so the jobs stay pending.
fn fill_cache_jobs(io: &Arc<IpfsIo>, room: usize) {
    for index in 0..MAX_PENDING_CACHE_WRITES - room {
        let key = CacheKey::Url(format!("filler-{index}"));
        assert!(io.schedule_cache_write(&key, bytes(b"f"), "http://example/filler"));
    }
}

/// Fills the byte bound of the background writer with two pending writes of one buffer, and
/// returns their keys. The caller holds every disk permit, and evicts the two keys before it
/// drops the permits, so no job writes the buffer.
fn fill_cache_bytes(io: &Arc<IpfsIo>) -> [CacheKey; 2] {
    let half = SharedBytes(Arc::new(vec![0u8; MAX_PENDING_CACHE_BYTES / 2]));
    let keys = ["half-a", "half-b"].map(|name| CacheKey::Url(name.to_owned()));
    for key in &keys {
        assert!(io.schedule_cache_write(key, half.clone(), "http://example/half"));
    }
    keys
}

/// Holds `key` as an eviction does: a write of `key` stages its file and then waits to publish.
async fn hold_cache_key(io: &IpfsIo, key: &str) -> tokio::sync::OwnedMutexGuard<()> {
    io.cache_writer.commit_lock(key).clone().lock_owned().await
}

/// How many operations hold `key` or wait for it. An operation that waits has run up to its wait.
fn key_holders(io: &IpfsIo, key: &str) -> usize {
    Arc::strong_count(io.cache_writer.commit_lock(key)) - 1
}

/// Holds cache publication as a trim does, until the returned sender drops. A write that holds
/// its key then waits in its blocking task, before it renames.
fn hold_cache_publication(io: &Arc<IpfsIo>) -> std::sync::mpsc::Sender<()> {
    let (release, released) = std::sync::mpsc::channel::<()>();
    let (held, is_held) = std::sync::mpsc::channel();
    let io = io.clone();
    std::thread::spawn(move || {
        let _trim = io.cache_writer.trim_lock.write_ignore_poison();
        held.send(()).unwrap();
        let _ = released.recv();
    });
    is_held.recv().unwrap();
    release
}

/// The names of the files in `dir`, without the published `filler-N` entries.
fn cache_files(dir: &Path) -> Vec<String> {
    fn filler(name: &str) -> bool {
        let index = name.strip_prefix("filler-");
        index.is_some_and(|index| index.parse::<usize>().is_ok())
    }
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| !filler(name))
        .collect();
    names.sort();
    names
}

/// How many staging files of `key` in `dir` hold `len` bytes.
fn staged(dir: &Path, key: &str, len: u64) -> usize {
    let prefix = format!("{key}.part-");
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
        .filter(|entry| entry.metadata().is_ok_and(|meta| meta.len() == len))
        .count()
}

fn bytes(data: &[u8]) -> SharedBytes {
    SharedBytes(Arc::new(data.to_vec()))
}

#[tokio::test]
async fn download_delivers_verified_bytes_while_background_cache_write_is_blocked() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-nonblocking");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;

        let server = Server::start().await;
        let hash = crate::content_hash::raw_cid(b"x");
        let key = CacheKey::Content(hash.clone());
        let bytes = download_x(&io, &server, "same", key.clone()).await.unwrap();
        assert_eq!(bytes.as_ref(), b"x");
        // The file is not published while the disk permits are held, and reads through the
        // cache already answer with the pending bytes.
        assert!(!dir.join(&hash).exists());
        assert_eq!(
            io.read_cached(key.name()).await.unwrap().as_deref(),
            Some(&b"x"[..])
        );

        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"x");
        assert_eq!(cache_files(&dir), [hash]);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("download stalled on blocked background cache write");
}

/// What the image processor does with a cache entry: it reads the entry and replaces it with a
/// processed copy.
#[tokio::test]
async fn a_cache_reader_sees_a_pending_download_and_its_replacement_outlives_the_pending_write() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-reader");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;

        let server = Server::start().await;
        let hash = crate::content_hash::raw_cid(b"x");
        let key = CacheKey::Content(hash.clone());
        download_x(&io, &server, "same", key).await.unwrap();
        assert!(!dir.join(&hash).exists());
        assert_eq!(
            io.read_cached(&hash).await.unwrap().as_deref(),
            Some(&b"x"[..])
        );

        io.cache_bytes(&hash, b"processed").await.unwrap();
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"processed");
        assert_eq!(
            io.read_cached(&hash).await.unwrap().as_deref(),
            Some(&b"processed"[..])
        );

        // The download's own write, let through late, leaves the processed copy in place.
        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"processed");
        assert_eq!(cache_files(&dir), [hash]);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("the cache reader did not finish");
}

#[tokio::test]
async fn a_download_the_background_writer_has_no_room_for_is_cached_before_it_returns() {
    timeout(LIMIT, async {
        // The byte bound is full: the download is on disk when it returns.
        let (io, dir) = cache_fixture("bg-bytes-full");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;
        let halves = fill_cache_bytes(&io);
        let server = Server::start().await;
        let hash = crate::content_hash::raw_cid(b"x");
        let key = CacheKey::Content(hash.clone());
        let bytes = download_x(&io, &server, "large", key).await.unwrap();
        assert_eq!(bytes.as_ref(), b"x");
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"x");

        for half in &halves {
            assert!(io.forget_disk_cache(half).await.unwrap());
        }
        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(cache_files(&dir), [hash]);
        std::fs::remove_dir_all(dir).unwrap();

        // The job bound is full after the first download: the next download is on disk when it
        // returns, while the first still waits.
        let (io, dir) = cache_fixture("bg-jobs-full");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;
        fill_cache_jobs(&io, 1);
        let first = CacheKey::Url("first".into());
        download_x(&io, &server, "first", first.clone())
            .await
            .unwrap();
        assert!(!dir.join("first").exists());
        download_x(&io, &server, "second", CacheKey::Url("second".into()))
            .await
            .unwrap();
        assert_eq!(std::fs::read(dir.join("second")).unwrap(), b"x");
        assert!(!dir.join("first").exists());
        assert_eq!(
            io.read_cached(first.name()).await.unwrap().as_deref(),
            Some(&b"x"[..])
        );

        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join("first")).unwrap(), b"x");
        assert_eq!(cache_files(&dir), ["first", "second"]);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("a download without room in the background writer did not finish");
}

#[tokio::test]
async fn background_cache_writer_bounds_pending_jobs_and_retained_bytes() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-bounds");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;
        let schedule = |name: &str, data: SharedBytes| {
            io.schedule_cache_write(&CacheKey::Url(name.into()), data, "http://example")
        };

        // A payload larger than the byte bound is refused by an empty writer.
        let oversized = SharedBytes(Arc::new(vec![0u8; MAX_PENDING_CACHE_BYTES + 1]));
        assert!(!schedule("oversized", oversized));
        // Two writes of one buffer fill the byte bound, and one more byte is refused.
        let halves = fill_cache_bytes(&io);
        assert!(!schedule("one-byte", bytes(b"z")));

        // Evicted writes publish nothing, and their jobs give the room back when they end.
        for half in &halves {
            assert!(io.forget_disk_cache(half).await.unwrap());
        }
        drop(blocker);
        flush_cache_writes(&io).await;
        assert!(cache_files(&dir).is_empty());

        // The last job of the job bound is accepted, and one more write is refused.
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;
        fill_cache_jobs(&io, 1);
        assert!(schedule("last", bytes(b"12345")));
        assert!(!schedule("refused", bytes(b"z")));

        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join("last")).unwrap(), b"12345");
        assert_eq!(cache_files(&dir), ["last"]);

        // Finished writes give their room back.
        assert!(schedule("after", bytes(b"ok")));
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join("after")).unwrap(), b"ok");
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("bounded cache writer did not drain");
}

#[tokio::test]
async fn forgetting_a_pending_cache_key_prevents_stale_background_publish() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-forget");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;

        let key = CacheKey::Url("bad-url".into());
        assert!(io.schedule_cache_write(&key, bytes(b"corrupt"), "http://example/bad"));
        assert!(io.read_cached(key.name()).await.unwrap().is_some());
        assert!(io.forget_disk_cache(&key).await.unwrap());
        assert!(io.read_cached(key.name()).await.unwrap().is_none());

        drop(blocker);
        flush_cache_writes(&io).await;
        assert!(cache_files(&dir).is_empty());
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("forgotten pending write was not cancelled");
}

#[tokio::test]
async fn overlapping_url_writes_keep_newest_and_content_writes_deduplicate() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-overlap");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;

        let url_key = CacheKey::Url("mutable".into());
        assert!(io.schedule_cache_write(&url_key, bytes(b"older"), "http://example/mutable"));
        assert!(io.schedule_cache_write(&url_key, bytes(b"newer"), "http://example/mutable"));
        assert_eq!(
            io.read_cached(url_key.name()).await.unwrap().as_deref(),
            Some(&b"newer"[..])
        );

        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join("mutable")).unwrap(), b"newer");
        assert_eq!(cache_files(&dir), ["mutable"]);
        std::fs::remove_dir_all(dir).unwrap();

        // This write takes the last job of the writer. The same content again needs no second
        // job, and other content finds no room.
        let (io, dir) = cache_fixture("bg-dedupe");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;
        fill_cache_jobs(&io, 1);
        let hash = crate::content_hash::raw_cid(b"same");
        let content_key = CacheKey::Content(hash.clone());
        let other_key = CacheKey::Content(crate::content_hash::raw_cid(b"other"));
        assert!(io.schedule_cache_write(&content_key, bytes(b"same"), "http://example/content"));
        assert!(io.schedule_cache_write(&content_key, bytes(b"same"), "http://example/content"));
        assert!(!io.schedule_cache_write(&other_key, bytes(b"other"), "http://example/other"));

        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), b"same");
        assert_eq!(cache_files(&dir), [hash]);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("overlapping background cache writes did not settle");
}

#[tokio::test]
async fn an_eviction_of_a_staged_background_write_leaves_no_file() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-evict-race");
        let key = CacheKey::Url("evict-race".into());

        let held = hold_cache_key(&io, key.name()).await;
        assert!(io.schedule_cache_write(&key, bytes(b"stale"), "http://example/evict-race"));
        until(|| staged(&dir, "evict-race", 5) == 1).await;

        // The eviction and the staged write both wait for the key. Whichever takes it first,
        // the entry ends absent.
        let forget = tokio::spawn({
            let io = io.clone();
            let key = key.clone();
            async move { io.forget_disk_cache(&key).await }
        });
        until(|| key_holders(&io, key.name()) == 3).await;
        drop(held);
        assert!(forget.await.unwrap().unwrap());
        flush_cache_writes(&io).await;

        assert!(io.read_cached(key.name()).await.unwrap().is_none());
        assert!(cache_files(&dir).is_empty());
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("the eviction of a staged write did not finish");
}

#[tokio::test]
async fn an_older_staged_write_cannot_replace_a_newer_one() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-order-race");
        let key = CacheKey::Url("order-race".into());

        // Both versions stage their file and wait for the key.
        let held = hold_cache_key(&io, key.name()).await;
        assert!(io.schedule_cache_write(&key, bytes(b"older"), "http://example/order-race"));
        until(|| staged(&dir, "order-race", 5) == 1).await;
        assert!(io.schedule_cache_write(&key, bytes(b"newer!"), "http://example/order-race"));
        until(|| staged(&dir, "order-race", 6) == 1).await;
        assert_eq!(
            io.read_cached(key.name()).await.unwrap().as_deref(),
            Some(&b"newer!"[..])
        );

        drop(held);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join("order-race")).unwrap(), b"newer!");
        assert_eq!(cache_files(&dir), ["order-race"]);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("overlapping publish ordering test did not finish");
}

#[tokio::test]
async fn an_eviction_dropped_part_way_never_removes_a_later_publish() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-cancel-evict");

        for stage in ["waiting", "granted", "unlinked"] {
            let name = format!("evict-cancel-{stage}");
            let key = CacheKey::Url(name.clone());
            std::fs::write(dir.join(&name), b"stale").unwrap();

            // The eviction waits for the key.
            let held = hold_cache_key(&io, &name).await;
            let forget = tokio::spawn({
                let io = io.clone();
                let key = key.clone();
                async move { io.forget_disk_cache(&key).await }
            });
            until(|| key_holders(&io, &name) == 2).await;
            match stage {
                // It is dropped while it waits.
                "waiting" => {
                    forget.abort();
                    let _ = forget.await;
                    drop(held);
                }
                // It is dropped with the key passed to it, before it runs again.
                "granted" => {
                    drop(held);
                    forget.abort();
                    let _ = forget.await;
                }
                // It is dropped after its unlink.
                _ => {
                    drop(held);
                    until(|| !dir.join(&name).exists()).await;
                    forget.abort();
                    let _ = forget.await;
                }
            }

            assert!(io.schedule_cache_write(&key, bytes(b"fresh"), "http://example/evict-cancel"));
            flush_cache_writes(&io).await;
            assert_eq!(std::fs::read(dir.join(&name)).unwrap(), b"fresh", "{name}");
        }
        assert_eq!(cache_files(&dir).len(), 3);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("cancelled eviction test did not finish");
}

#[tokio::test]
async fn trim_cache_does_not_block_on_stalled_background_writer_and_prevents_post_trim_publish() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("bg-trim-nonblocking");

        // Existing cached file larger than the trim budget.
        std::fs::write(dir.join("existing"), b"0123456789").unwrap();

        // The first write takes the one free disk permit, stages its file and waits for its key.
        // The second write waits for the permit.
        let _busy = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES - 1).await;
        let held = hold_cache_key(&io, "paused-fill").await;
        assert!(io.schedule_cache_write(
            &CacheKey::Url("paused-fill".into()),
            bytes(b"active-bytes"),
            "http://example/paused-fill",
        ));
        until(|| staged(&dir, "paused-fill", 12) == 1).await;
        assert!(io.schedule_cache_write(
            &CacheKey::Url("queued-fill".into()),
            bytes(b"queued-bytes"),
            "http://example/queued-fill",
        ));

        // `trim_cache` returns while the first write is still stalled, and removes the staging
        // file of that write with the existing entry.
        tokio::task::spawn_blocking({
            let io = io.clone();
            move || io.trim_cache(5)
        })
        .await
        .unwrap();
        assert!(cache_files(&dir).is_empty());

        // The queued job ends once the writer closes, which leaves only the stalled one.
        until(|| io.cache_writer.stats().pending_jobs == 1).await;

        // The stalled write, let through after the trim, publishes nothing.
        drop(held);
        flush_cache_writes(&io).await;
        assert!(cache_files(&dir).is_empty());

        // No write is accepted after the trim.
        assert!(io.schedule_cache_write(
            &CacheKey::Url("after-trim".into()),
            bytes(b"late-bytes"),
            "http://example/after-trim",
        ));
        flush_cache_writes(&io).await;
        assert!(cache_files(&dir).is_empty());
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

        // The direct write stages its file and waits for its key.
        let held = hold_cache_key(&io, "direct-fill").await;
        let direct_task = tokio::spawn({
            let io = io.clone();
            async move { io.cache_bytes("direct-fill", b"direct-bytes").await }
        });
        until(|| staged(&dir, "direct-fill", 12) == 1).await;

        // `trim_cache` returns while the direct write is still stalled, and removes the staging
        // file of that write with the existing entry.
        tokio::task::spawn_blocking({
            let io = io.clone();
            move || io.trim_cache(5)
        })
        .await
        .unwrap();
        assert!(cache_files(&dir).is_empty());

        // The direct write, let through after the trim, publishes nothing.
        drop(held);
        assert!(!direct_task.await.unwrap().unwrap());
        assert!(cache_files(&dir).is_empty());

        // A direct write after the trim publishes nothing, and says so.
        let late = io.cache_bytes("after-trim-direct", b"late-bytes").await;
        assert!(!late.unwrap());
        assert!(cache_files(&dir).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("direct cache_bytes vs trim_cache test did not finish");
}

/// What other processes leave when they exit during a write. One of them had this process's id.
#[tokio::test]
async fn trim_cache_keeps_the_staging_files_of_other_processes() {
    let (io, dir) = cache_fixture("trim-left-over");
    let same_id = format!("asset.part-{}-7", std::process::id());
    std::fs::write(dir.join(&same_id), b"partial").unwrap();
    std::fs::write(dir.join("asset.part-00000000000000aa-7"), b"partial").unwrap();
    std::fs::write(dir.join("entry"), b"bytes").unwrap();

    // They are cache files to the trim, which removes them by age when the cache is over its size.
    io.trim_cache(u64::MAX);
    let mut kept = [
        "asset.part-00000000000000aa-7".to_owned(),
        same_id,
        "entry".to_owned(),
    ];
    kept.sort();
    assert_eq!(cache_files(&dir), kept);
    io.trim_cache(0);
    assert!(cache_files(&dir).is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_refused_write_of_a_mutable_url_keeps_its_pending_older_version_until_it_is_replaced() {
    timeout(LIMIT, async {
        // The older version takes the last job of the writer.
        let (io, dir) = cache_fixture("saturated-url");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;
        fill_cache_jobs(&io, 1);
        let key = CacheKey::Url("mutable-url".to_owned());
        assert!(io.schedule_cache_write(&key, bytes(b"v1-older"), "http://u"));

        // The newer version finds no room, and the older one stays in the cache.
        assert!(!io.schedule_cache_write(&key, bytes(b"v2-newer"), "http://u"));
        assert_eq!(
            io.read_cached(key.name()).await.unwrap().as_deref(),
            Some(b"v1-older".as_slice())
        );

        // The download then publishes the newer version itself, which replaces the older one.
        io.cache_bytes(key.name(), b"v2-newer").await.unwrap();
        assert_eq!(
            io.read_cached(key.name()).await.unwrap().as_deref(),
            Some(b"v2-newer".as_slice())
        );

        // The older write, let through late, publishes nothing.
        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join("mutable-url")).unwrap(), b"v2-newer");
        assert_eq!(cache_files(&dir), ["mutable-url"]);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("refused mutable url test did not finish");
}

#[tokio::test]
async fn a_direct_write_that_fails_to_publish_leaves_the_pending_write_in_place() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("direct-rename-fails");
        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;

        let key = CacheKey::Url("entry".to_owned());
        assert!(io.schedule_cache_write(&key, bytes(b"pending"), "http://u"));

        // A folder in the entry's place makes the rename of the direct write fail.
        std::fs::create_dir(dir.join("entry")).unwrap();
        assert!(io.cache_bytes("entry", b"direct").await.is_err());
        assert_eq!(
            io.read_cached(key.name()).await.unwrap().as_deref(),
            Some(b"pending".as_slice())
        );
        assert_eq!(cache_files(&dir), ["entry"]);

        // The pending write still publishes its bytes.
        std::fs::remove_dir(dir.join("entry")).unwrap();
        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(std::fs::read(dir.join("entry")).unwrap(), b"pending");
        assert_eq!(cache_files(&dir), ["entry"]);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("failed direct cache_bytes test did not finish");
}

#[tokio::test]
async fn a_direct_write_dropped_part_way_never_publishes_after_a_later_eviction() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("cancelled-direct-commit-lock");
        let write = |name: &str| {
            let io = io.clone();
            let name = name.to_owned();
            tokio::spawn(async move { io.cache_bytes(&name, b"stale").await })
        };

        for stage in ["waiting", "granted"] {
            let name = format!("cancel-direct-{stage}");
            // The write stages its file and waits for the key.
            let held = hold_cache_key(&io, &name).await;
            let direct = write(&name);
            until(|| key_holders(&io, &name) == 2).await;
            if stage == "granted" {
                // The key passes to the write, which is dropped before it runs again.
                drop(held);
            }
            direct.abort();
            let _ = direct.await;
            assert!(cache_files(&dir).is_empty(), "{name}");
        }

        // The write is dropped while its rename waits in the blocking task. The eviction waits
        // for that rename, so the entry does not come back after it.
        let name = "cancel-direct-renaming";
        let key = CacheKey::Url(name.to_owned());
        let publication = hold_cache_publication(&io);
        let direct = write(name);
        until(|| key_holders(&io, name) == 1).await;
        direct.abort();
        let _ = direct.await;
        // With the write gone, the key still has a holder: the blocking task, which has the
        // staged file and waits to rename it.
        assert_eq!(key_holders(&io, name), 1);
        assert_eq!(staged(&dir, name, 5), 1);
        let forget = tokio::spawn({
            let io = io.clone();
            async move { io.forget_disk_cache(&key).await }
        });
        until(|| key_holders(&io, name) == 2).await;
        drop(publication);
        assert!(forget.await.unwrap().unwrap());
        assert!(cache_files(&dir).is_empty());
        std::fs::remove_dir(dir).unwrap();
    })
    .await
    .expect("cancelled direct cache_bytes test did not finish");
}

#[tokio::test]
async fn non_single_segment_keys_are_rejected_and_stats_track_saturation() {
    timeout(LIMIT, async {
        let (io, dir) = cache_fixture("key-validation-and-stats");
        assert!(io.cache_bytes("./entry", b"x").await.is_err());
        assert!(io.cache_bytes("sub/entry", b"x").await.is_err());
        assert!(io.read_cached("./entry").await.unwrap().is_none());
        assert!(io.read_cached("sub/entry").await.unwrap().is_none());
        // The background writer leaves such a key to the direct write, which reports it.
        let aliased = CacheKey::Url("./entry".into());
        assert!(!io.schedule_cache_write(&aliased, bytes(b"x"), "http://example/aliased"));
        assert_eq!(io.cache_writer.stats().saturated_fallbacks, 0);
        assert!(cache_files(&dir).is_empty());

        let blocker = hold_cache_io(&io, MAX_CONCURRENT_CACHE_WRITES).await;
        fill_cache_jobs(&io, 0);
        let stats = io.cache_writer.stats();
        assert_eq!(stats.pending_jobs, MAX_PENDING_CACHE_WRITES);
        assert_eq!(stats.pending_bytes, MAX_PENDING_CACHE_WRITES);
        assert_eq!(stats.saturated_fallbacks, 0);

        assert!(!io.schedule_cache_write(
            &CacheKey::Url("overflow".into()),
            bytes(b"z"),
            "http://example/overflow"
        ));
        assert_eq!(io.cache_writer.stats().saturated_fallbacks, 1);

        drop(blocker);
        flush_cache_writes(&io).await;
        assert_eq!(io.cache_writer.stats().pending_jobs, 0);
        assert_eq!(io.cache_writer.stats().pending_bytes, 0);
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await
    .expect("key validation and stats test did not finish");
}
