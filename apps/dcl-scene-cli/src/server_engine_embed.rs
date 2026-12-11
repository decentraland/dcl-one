//! The Explorer's headless engine carried inside this binary: build.rs embeds
//! the package pinned in server-engine-release.lock (or
//! SERVER_ENGINE_EMBED_BIN; nothing on a target the engine is not published
//! for), the engine and its scene-runtime sidecar, deflated. They are inflated
//! once per user into one directory of [`crate::embed_dir`] keyed by [`TAG`],
//! a content hash, so a new build never runs an old engine and the engine
//! finds its sidecar beside it.

use std::path::{Path, PathBuf};

include!(concat!(env!("OUT_DIR"), "/server_engine_embed_data.rs"));

pub fn present() -> bool {
    !FILES.is_empty()
}

/// Two threads extracting the same TAG would each inflate 200 MB and collide
/// on a staging name.
static EXTRACT: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The embedded engine on disk, its sidecar beside it; none when this build
/// embeds no engine or it cannot be unpacked.
pub fn ensure_extracted() -> Option<PathBuf> {
    if FILES.is_empty() {
        return None;
    }
    let _guard = EXTRACT.lock().unwrap_or_else(|e| e.into_inner());
    let unpacked = crate::embed_dir::root().and_then(|dir| {
        let root = dir.join("dcl-server-engine").join(TAG);
        extract_into(&root).map(|()| root.join(BIN_NAME))
    });
    match unpacked {
        Ok(bin) => Some(bin),
        Err(e) => {
            crate::ux::note_stderr(format!("embedded server engine could not be unpacked: {e}"));
            None
        }
    }
}

fn extract_into(root: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(root)?;
    for (name, packed, raw_len) in FILES {
        let path = root.join(name);
        if std::fs::metadata(&path).is_ok_and(|m| m.len() == *raw_len as u64) {
            continue;
        }
        let bytes = inflate(packed, *raw_len)?;
        let tmp = root.join(format!(".{name}.tmp-{}", std::process::id()));
        crate::exec_file::write_new(&tmp, &bytes, true)?;
        std::fs::rename(&tmp, &path)?;
    }
    Ok(())
}

fn inflate(packed: &[u8], raw_len: usize) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::with_capacity(raw_len);
    flate2::read::DeflateDecoder::new(packed).read_to_end(&mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_embedded_engine_comes_with_its_sidecar() {
        if !present() {
            assert_eq!(TAG, "none");
            assert_eq!(VERSION, "none");
            return;
        }
        assert_eq!(FILES.len(), 2, "the engine and its sidecar");
        assert!(FILES.iter().any(|(name, _, _)| *name == BIN_NAME));
        assert!(
            FILES
                .iter()
                .any(|(name, _, _)| name.starts_with("dcl_deno_ipc"))
        );
        assert_ne!(VERSION, "none");
    }

    #[test]
    fn extraction_puts_the_sidecar_beside_the_engine_and_is_idempotent() {
        let Some(first) = ensure_extracted() else {
            return;
        };
        assert!(first.is_file());
        let dir = first.parent().unwrap();
        for (name, _, raw_len) in FILES {
            assert_eq!(
                std::fs::metadata(dir.join(name)).unwrap().len(),
                *raw_len as u64,
                "{name}"
            );
        }
        assert_eq!(ensure_extracted().as_deref(), Some(first.as_path()));
    }
}
