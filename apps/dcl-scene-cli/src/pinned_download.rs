//! How build.rs downloads what a `*-release.lock` pins, in a file of its own so the crate's
//! tests run it.

use std::path::Path;
use std::process::{Command, ExitStatus};

/// Downloads `url` to `dest`. Whatever fails, a busy host or a cut connection, is tried five
/// more times, after 1, 2, 4, 8 and 16 s or a longer `Retry-After`; no try starts after two
/// minutes. A connection not made in 20 s, or a transfer that stands still for 30 s, has failed.
/// The caller checks the hash.
pub fn download(url: &str, dest: &Path) -> std::io::Result<ExitStatus> {
    Command::new("curl")
        .args(["-fsSL", "--retry", "5", "--retry-all-errors"])
        .args(["--retry-max-time", "120", "--connect-timeout", "20"])
        .args(["--speed-limit", "1024", "--speed-time", "30", "-o"])
        .arg(dest)
        .arg(url)
        .status()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn a_download_that_was_cut_short_starts_again() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/pinned", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for body in ["pin", "pinned"] {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = stream.read(&mut [0; 1024]);
                let head = "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close";
                let _ = write!(stream, "{head}\r\n\r\n{body}");
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("file");
        assert!(download(&url, &dest).unwrap().success());
        assert_eq!(std::fs::read(&dest).unwrap(), b"pinned");
    }
}
