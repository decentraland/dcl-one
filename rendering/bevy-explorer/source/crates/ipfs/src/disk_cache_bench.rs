//! Benchmark of a download that fills the native disk cache. A loopback HTTP server gives the
//! bytes, the cache is a new directory on a file system, and each download has a new cache key.
//!
//! Run: `cargo test --release -p ipfs --lib -- --ignored --nocapture download::disk_cache_bench`
//!
//! The cache directory is made in the system temporary directory; set `TMPDIR` to measure another
//! disk. A download prints two lines: the time until it returns the bytes (`returned`) and the
//! time until its entry is a file of the cache (`cached`). The `trim` line is the time of
//! `trim_cache` called when a download returns.

use std::{
    hint::black_box,
    io::{BufRead, Write},
    time::Duration,
};

use bevy::platform::time::Instant;

use super::*;
use crate::{cache_writer::tests::flush_cache_writes, download::tests::cache_fixture};

const WARMUP_DOWNLOADS: usize = 5;
const DOWNLOADS: usize = 100;
const TRIMS: usize = 20;
/// The longest wait for a write of the cache.
const WRITE_LIMIT: Duration = Duration::from_secs(30);

/// Answers each request with `size` bytes, on connections that stay open.
fn serve(size: usize) -> std::net::SocketAddr {
    let mut response = format!("HTTP/1.1 200 OK\r\nContent-Length: {size}\r\n\r\n").into_bytes();
    response.extend((0..size).map(|index| (index * 31 % 251) as u8));
    let response = Arc::new(response);
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let response = response.clone();
            std::thread::spawn(move || {
                stream.set_nodelay(true).unwrap();
                let mut request = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                loop {
                    line.clear();
                    match request.read_line(&mut line) {
                        Ok(0) | Err(_) => return,
                        Ok(_) if line == "\r\n" => {
                            if stream.write_all(&response).is_err() {
                                return;
                            }
                        }
                        Ok(_) => {}
                    }
                }
            });
        }
    });
    address
}

struct Cache {
    io: Arc<IpfsIo>,
    dir: PathBuf,
    server: std::net::SocketAddr,
    next: usize,
}

impl Cache {
    fn new(server: std::net::SocketAddr) -> Self {
        let (io, dir) = cache_fixture("disk-cache-bench");
        Self {
            io,
            dir,
            server,
            next: 0,
        }
    }

    /// Downloads under a new cache key. Returns the microseconds until the bytes came back, and
    /// the path of the cache entry.
    async fn download(&mut self) -> (f64, PathBuf) {
        let name = format!("asset-{}", self.next);
        self.next += 1;
        let remote = format!("http://{}/{name}", self.server);
        let key = CacheKey::Url(name.clone());
        let start = Instant::now();
        let bytes = self
            .io
            .clone()
            .download(0, PathBuf::from("asset"), remote, Some(key), None)
            .await
            .unwrap();
        let returned = start.elapsed().as_secs_f64() * 1e6;
        black_box(bytes);
        (returned, self.dir.join(name))
    }

    /// Waits for pending background writers to finish, then removes the temporary cache directory.
    async fn remove(self) {
        tokio::time::timeout(WRITE_LIMIT, flush_cache_writes(&self.io))
            .await
            .expect("background cache writes did not finish");
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Waits until `entry` is a file of the cache.
fn wait_for(entry: &Path) {
    let start = Instant::now();
    while !entry.exists() {
        assert!(start.elapsed() < WRITE_LIMIT, "{entry:?} is not cached");
        std::thread::yield_now();
    }
}

fn line(name: &str, mut micros: Vec<f64>) {
    micros.sort_by(f64::total_cmp);
    let count = micros.len();
    println!(
        "disk_cache {name}: median {:.1} us, p95 {:.1}, min {:.1}, max {:.1}, samples {count}",
        micros[count / 2],
        micros[count * 95 / 100],
        micros[0],
        micros[count - 1],
    );
}

async fn downloads(label: &str, size: usize) {
    let mut cache = Cache::new(serve(black_box(size)));
    for _ in 0..WARMUP_DOWNLOADS {
        let (_, entry) = cache.download().await;
        wait_for(&entry);
    }
    let mut returned = Vec::with_capacity(DOWNLOADS);
    let mut cached = Vec::with_capacity(DOWNLOADS);
    for _ in 0..DOWNLOADS {
        let start = Instant::now();
        let (micros, entry) = cache.download().await;
        wait_for(&entry);
        cached.push(start.elapsed().as_secs_f64() * 1e6);
        returned.push(micros);
    }
    cache.remove().await;
    line(&format!("{label}_returned"), returned);
    line(&format!("{label}_cached"), cached);
}

async fn trims(size: usize) {
    let server = serve(size);
    let mut micros = Vec::with_capacity(TRIMS);
    for _ in 0..TRIMS {
        let mut cache = Cache::new(server);
        let (_, entry) = cache.download().await;
        wait_for(&entry);
        cache.download().await;
        let start = Instant::now();
        cache.io.trim_cache(u64::MAX);
        micros.push(start.elapsed().as_secs_f64() * 1e6);
        cache.remove().await;
    }
    line("trim_when_a_download_returns", micros);
}

#[test]
#[ignore = "benchmark"]
fn bench_disk_cache_fill() {
    IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            downloads("64KiB", 64 * 1024).await;
            downloads("1MiB", 1024 * 1024).await;
            trims(64 * 1024).await;
        });
}
