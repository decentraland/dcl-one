//! The abgen asset-bundle server, carried inside this binary: build.rs embeds
//! the release pinned in abgen-release.lock (or ABGEN_EMBED_BIN), deflated,
//! with the size and SHA-256 of each file. It is inflated into the user's own
//! cache directory and verified there ([`crate::private_cache`]), in a folder
//! named by [`KEY`], the version and a content hash, so a user unpacks it once
//! and a new abgen never races an old one.

use std::path::{Path, PathBuf};

use anyhow::Result;

use crate::private_cache::{Entry, Tree};

include!(concat!(env!("OUT_DIR"), "/abgen_embed_data.rs"));

pub fn present() -> bool {
    !FILES.is_empty()
}

/// The embedded abgen, to run: unpacked and verified, or None when this build
/// carries none. An unpack that fails is an error that says what there is to
/// do; what `start` runs then is [`crate::asset_bundles::resolve_bin`]'s to
/// say.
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
    what: "the embedded abgen (the asset-bundle server)",
    name: "abgen",
    key: KEY,
    entries: FILES,
    without: "to run another abgen, name it in ABGEN_BIN; to preview without asset bundles, pass \
              --no-asset-bundles",
};

/// The content of one of [`FILES`], inflated.
fn read(entry: &Entry) -> Result<Vec<u8>> {
    use std::io::Read;
    let at = FILES.iter().position(|file| file.rel == entry.rel);
    let packed = at.and_then(|at| PACKED.get(at));
    let packed = packed.ok_or_else(|| anyhow::anyhow!("{} is not embedded", entry.rel))?;
    let mut out = Vec::with_capacity(usize::try_from(entry.size).unwrap_or(0));
    flate2::read::DeflateDecoder::new(*packed).read_to_end(&mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_binary_carries_an_abgen() {
        assert!(
            present(),
            "every build embeds abgen; see abgen-release.lock"
        );
        assert!(!BIN_NAME.is_empty());
        assert!(KEY.starts_with(VERSION) && KEY.len() > VERSION.len() + 16);
        assert!(
            FILES
                .iter()
                .any(|file| file.rel == BIN_NAME && file.executable)
        );
        assert_eq!(FILES.len(), PACKED.len());
    }

    #[test]
    fn extraction_yields_a_runnable_binary_and_is_idempotent() {
        let home = tempfile::tempdir().unwrap();
        let extracted = || extracted_in(Some(home.path())).unwrap();
        let first = extracted().expect("embedded abgen extracts");
        assert!(first.is_file());
        let root = home.path().join("dcl-scene-cli/abgen").join(KEY);
        assert_eq!(first, root.join(BIN_NAME));
        let total: u64 = FILES.iter().map(|file| file.size).sum();
        assert!(total > 1_000_000, "embedded abgen bundle is {total} bytes");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = std::fs::metadata(&first).unwrap();
            assert_eq!(meta.permissions().mode() & 0o7777, 0o700);
        }
        let written = std::fs::metadata(&first).unwrap().modified().unwrap();
        assert_eq!(extracted().as_deref(), Some(first.as_path()));
        assert_eq!(
            std::fs::metadata(&first).unwrap().modified().unwrap(),
            written,
            "a second call writes nothing"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_file_of_the_right_size_and_other_content_is_written_again() {
        crate::private_cache::scenarios::same_size_other_content_is_written_again(&TREE, &read);
    }

    #[cfg(unix)]
    #[test]
    fn a_directory_others_can_write_is_refused() {
        crate::private_cache::scenarios::a_directory_others_can_write_is_refused(&TREE);
    }
}
