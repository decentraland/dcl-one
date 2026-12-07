//! The directories the node keeps under `STORAGE_ROOT_FOLDER`, named for their data
//! (`docs/adr/2026-11-24-node-volume-layout.md`). `tooling/migration/blobs.py` `NAMESPACES`
//! repeats this list, and its tests hold the two equal.

use std::path::{Path, PathBuf};

use tracing::warn;

/// A namespace, the name its directory had before the volume layout, how its files are kept and
/// which root holds it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Namespace {
    pub path: &'static str,
    pub earlier: Option<&'static str>,
    pub class: Class,
    pub root: Root,
}

/// How a namespace's files are kept, the top-level directory of its path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// Hash-addressed files a database row names; backed up, removed when no row names them.
    Blobs,
}

impl Class {
    pub const fn dir(self) -> &'static str {
        match self {
            Self::Blobs => "blobs",
        }
    }
}

/// Which volume root holds a namespace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Root {
    /// `STORAGE_ROOT_FOLDER`, which every replica of a deployment sees.
    Shared,
}

/// Wearable and emote files, private until published.
pub const ITEM_FILES: Namespace = Namespace {
    path: "blobs/item-files",
    earlier: Some("item-files"),
    class: Class::Blobs,
    root: Root::Shared,
};

pub const NAMESPACES: &[Namespace] = &[ITEM_FILES];

impl Namespace {
    /// The namespace's directory under `root` when it exists, else its earlier name when that
    /// exists, else the namespace (a fresh volume starts in the layout). The node moves nothing.
    pub async fn resolve(&self, root: &Path) -> std::io::Result<PathBuf> {
        let current = root.join(self.path);
        let earlier = self.earlier.map(|name| root.join(name));
        let current_exists = tokio::fs::try_exists(&current).await?;
        if let Some(earlier) = earlier {
            let earlier_exists = tokio::fs::try_exists(&earlier).await?;
            if current_exists && earlier_exists {
                warn!(
                    namespace = %current.display(),
                    earlier = %earlier.display(),
                    "both the namespace and its earlier name exist; reading the namespace"
                );
            } else if earlier_exists {
                return Ok(earlier);
            }
        }
        Ok(current)
    }
}

#[cfg(test)]
mod tests;
