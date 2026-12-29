//! Where a running preview leaves its capability token for this user's own
//! tooling: `.dcl-one/preview-<port>.token`, readable by the owner only. The
//! `storage` CLI and `host` read it to reach the preview's storage routes,
//! which want the token from every caller, reader or writer. The work folder is never
//! served or published, and holds the storage database already.

use std::path::{Path, PathBuf};

/// The environment variable a host isolate started by the preview gets the
/// token in.
pub const TOKEN_ENV: &str = "DCL_SCENE_CLI_PREVIEW_TOKEN";

/// The environment variable a host isolate started by `host` gets the path
/// of the token file in: the preview it joins may start later, or restart
/// and leave another token there.
pub const TOKEN_FILE_ENV: &str = "DCL_SCENE_CLI_PREVIEW_TOKEN_FILE";

fn path(root: &Path, port: u16) -> PathBuf {
    root.join(".dcl-one").join(format!("preview-{port}.token"))
}

/// The file of one run; dropping it takes the file away, unless another run
/// on the same port has replaced it since.
pub struct Written {
    path: PathBuf,
    token: String,
}

impl Drop for Written {
    fn drop(&mut self) {
        if std::fs::read_to_string(&self.path).is_ok_and(|on_disk| on_disk.trim() == self.token) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Writes the token of the preview on `port` for the project at `root`.
pub fn write(root: &Path, port: u16, token: &str) -> std::io::Result<Written> {
    use std::io::Write;
    crate::scene::work_dir(root)?;
    let path = path(root, port);
    // A file left by an earlier run may be open to others; start from none.
    let _ = std::fs::remove_file(&path);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(&path)?.write_all(token.as_bytes())?;
    Ok(Written {
        path,
        token: token.to_string(),
    })
}

/// Where the preview at `base` leaves its token, when `base` is on this
/// machine: the file may not be there yet, and holds another token after the
/// preview restarts. A base anywhere else has none.
pub fn file_for_base(root: &Path, base: &str) -> Option<PathBuf> {
    // `localhost:8000` alone parses as a URL of scheme `localhost`.
    let url = match base.contains("://") {
        true => url::Url::parse(base),
        false => url::Url::parse(&format!("http://{base}")),
    }
    .ok()?;
    let loopback = match url.host()? {
        url::Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    };
    loopback.then(|| path(root, url.port_or_known_default().unwrap_or(80)))
}

/// The token of the preview at `base`, when `base` is on this machine and a
/// preview of the project at `root` left one for its port. A base anywhere
/// else never gets the token.
pub fn for_base(root: &Path, base: &str) -> Option<String> {
    let token = std::fs::read_to_string(file_for_base(root, base)?).ok()?;
    let token = token.trim();
    (!token.is_empty()).then(|| token.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::start::testkit::Tmp;

    #[test]
    fn the_token_is_read_back_for_a_loopback_base_on_its_port_only() {
        let tmp = Tmp::new("preview-token");
        let written = write(&tmp.0, 8123, "s3cret").unwrap();
        for base in [
            "http://127.0.0.1:8123",
            "http://localhost:8123/",
            "ws://[::1]:8123/mini-comms/room-1/host",
            "127.0.0.1:8123",
            "localhost:8123",
            "localhost:8123/",
        ] {
            assert_eq!(for_base(&tmp.0, base).as_deref(), Some("s3cret"), "{base}");
        }
        assert_eq!(for_base(&tmp.0, "http://127.0.0.1:8124"), None);
        assert_eq!(
            for_base(&tmp.0, "https://storage.example:8123"),
            None,
            "a base that is not this machine never gets the token"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(path(&tmp.0, 8123))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        drop(written);
        assert_eq!(for_base(&tmp.0, "http://127.0.0.1:8123"), None);
    }

    #[test]
    fn the_file_of_a_loopback_base_is_named_before_a_preview_writes_it() {
        let tmp = Tmp::new("preview-token-file");
        let file = file_for_base(&tmp.0, "localhost:8123").unwrap();
        assert_eq!(file, path(&tmp.0, 8123));
        assert!(!file.exists());
        assert_eq!(file_for_base(&tmp.0, "https://storage.example:8123"), None);
        let _first = write(&tmp.0, 8123, "first").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "first");
        let _second = write(&tmp.0, 8123, "second").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "second");
    }

    #[test]
    fn a_later_run_on_the_port_keeps_its_file_when_the_earlier_one_ends() {
        let tmp = Tmp::new("preview-token-rerun");
        let first = write(&tmp.0, 8123, "first").unwrap();
        let _second = write(&tmp.0, 8123, "second").unwrap();
        drop(first);
        assert_eq!(
            for_base(&tmp.0, "http://127.0.0.1:8123").as_deref(),
            Some("second")
        );
    }
}
