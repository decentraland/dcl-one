//! The livekit-server carried inside this binary: build.rs embeds the release
//! pinned in livekit-release.lock (or LIVEKIT_EMBED_BIN; nothing on a target
//! LiveKit publishes no release for), one static executable, deflated, with
//! its size and SHA-256. It is inflated once per user into that user's own
//! cache directory and verified there ([`crate::private_cache`]), in a folder
//! named by [`KEY`], the version and a content hash, so a new build never runs
//! an old server.

use std::path::{Path, PathBuf};

use anyhow::Result;

use crate::private_cache::{Entry, Tree};

include!(concat!(env!("OUT_DIR"), "/livekit_embed_data.rs"));

pub fn present() -> bool {
    !FILES.is_empty()
}

/// The embedded server, to run: unpacked and verified, or None when this
/// build carries none. An unpack that fails is an error that says what there
/// is to do; what `start` runs then is [`crate::livekit_server::resolve_bin`]'s
/// to say.
pub fn ensure_extracted() -> Result<Option<PathBuf>> {
    extracted_in(None)
}

/// [`ensure_extracted`], below `home` when that is given in place of the
/// user's cache directory.
pub(crate) fn extracted_in(home: Option<&Path>) -> Result<Option<PathBuf>> {
    if FILES.is_empty() {
        return Ok(None);
    }
    let root = crate::private_cache::unpack(home, &TREE, read)?;
    Ok(Some(root.join(BIN_NAME)))
}

/// Where the embedded program runs from once the system has refused to
/// start `bin`, the one in the user's cache directory, with `denied`
/// ([`crate::private_cache::retry_in_temporary`]).
pub(crate) fn retry_in_temporary(bin: &Path, denied: std::io::ErrorKind) -> Option<PathBuf> {
    let root = crate::private_cache::retry_in_temporary(&TREE, read, bin, denied)?;
    Some(root.join(BIN_NAME))
}

pub(crate) const TREE: Tree = Tree {
    what: "the embedded livekit-server",
    name: "livekit",
    key: KEY,
    entries: FILES,
    without: "to run another livekit-server, name it in LIVEKIT_SERVER_BIN; to keep comms on the \
              built-in ws-room, without voice, pass --no-livekit",
};

/// The content of the one file of [`FILES`], inflated.
fn read(entry: &Entry) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::with_capacity(usize::try_from(entry.size).unwrap_or(0));
    flate2::read::DeflateDecoder::new(PACKED).read_to_end(&mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    #[test]
    fn the_binary_carries_a_livekit_server() {
        if std::env::var("LIVEKIT_EMBED_BIN").is_ok_and(|v| v.eq_ignore_ascii_case("none")) {
            return;
        }
        assert!(
            present(),
            "livekit-release.lock names a release for this target, so FILES must not be empty"
        );
        assert_ne!(VERSION, "none");
        assert!(KEY.starts_with(VERSION) && KEY.len() > VERSION.len() + 16);
        assert!(FILES[0].rel == BIN_NAME && FILES[0].executable);
    }

    #[test]
    fn extraction_yields_a_runnable_server_and_is_idempotent() {
        if !present() {
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let extracted = || extracted_in(Some(home.path())).unwrap();
        let first = extracted().expect("extract");
        let root = home.path().join("dcl-scene-cli/livekit").join(KEY);
        assert_eq!(first, root.join(BIN_NAME));
        let modified = std::fs::metadata(&first).unwrap().modified().unwrap();
        let second = extracted().expect("extract again");
        assert_eq!(first, second);
        assert_eq!(
            std::fs::metadata(&second).unwrap().modified().unwrap(),
            modified,
            "a second call must not rewrite the file"
        );
        let out = std::process::Command::new(&first)
            .arg("--version")
            .output()
            .expect("run the extracted livekit-server");
        let text = String::from_utf8_lossy(&out.stdout).into_owned()
            + &String::from_utf8_lossy(&out.stderr);
        assert!(text.contains("livekit-server version"), "{text}");
    }

    #[cfg(unix)]
    #[test]
    fn a_file_of_the_right_size_and_other_content_is_written_again() {
        if present() {
            crate::private_cache::scenarios::same_size_other_content_is_written_again(&TREE, &read);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_directory_others_can_write_is_refused() {
        if present() {
            crate::private_cache::scenarios::a_directory_others_can_write_is_refused(&TREE);
        }
    }
}
