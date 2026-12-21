//! Where the blob store's trees and upload scratch live: one argument group that `serve` and
//! every operator command opening the store flatten, so maintenance opens the tree `serve` does.

use std::num::NonZeroU64;
use std::path::PathBuf;

use clap::Args;

use crate::node::FleetTopology;

/// `STORAGE_ROOT_FOLDER` and the directories that override its layout one by one.
///
/// Unset, every directory sits where it always has: `<root>/contents`, `<root>/item-files` and
/// the upload scratch root `<root>/tmp`. Each `_DIR` setting names one of them elsewhere and
/// leaves the others under the root. By default nothing is moved or migrated: pointing a setting at
/// a new directory opens that directory as it is.
#[derive(Args, Clone, Debug)]
pub struct StorageConfig {
    #[arg(
        long,
        env = "STORAGE_ROOT_FOLDER",
        default_value = "/var/lib/catalyst/content"
    )]
    pub storage_root_folder: String,

    /// Require provisioned, writable blob trees for readiness, writes and collection.
    /// Defaults to true for multiple API processes and fleet job standbys.
    #[arg(long, env = "STORAGE_REQUIRE_AVAILABLE", action = clap::ArgAction::Set)]
    pub storage_require_available: Option<bool>,

    /// Deadline in milliseconds for one complete guarded probe across all blob trees.
    #[arg(long, env = "STORAGE_PROBE_TIMEOUT_MS", default_value_t = 1000,
          value_parser = clap::value_parser!(u64).range(100..=10000))]
    pub storage_probe_timeout_ms: u64,

    /// The content tree (`<shard>/<cid>`) in place of `<STORAGE_ROOT_FOLDER>/contents`;
    /// absolute. A gateway serving `/contents` must alias the same directory.
    #[arg(long, env = "STORAGE_CONTENT_DIR", value_parser = absolute_dir)]
    pub storage_content_dir: Option<PathBuf>,

    /// The private item-files tree in place of `<STORAGE_ROOT_FOLDER>/item-files`; absolute,
    /// apart from the content tree.
    #[arg(long, env = "STORAGE_ITEM_FILES_DIR", value_parser = absolute_dir)]
    pub storage_item_files_dir: Option<PathBuf>,

    /// The restricted player-report evidence tree (`<shard>/<cid>`); absolute, apart from every
    /// other tree, and never aliased by a gateway. Unset, new evidence goes to the content tree
    /// as before while the content tree is `<STORAGE_ROOT_FOLDER>/contents`, and is refused once
    /// `STORAGE_CONTENT_DIR` moves it. Evidence already stored keeps the tree its row names.
    #[arg(long, env = "STORAGE_REPORT_EVIDENCE_DIR", value_parser = absolute_dir)]
    pub storage_report_evidence_dir: Option<PathBuf>,

    /// Additional content trees that must match before publication, as comma-separated absolute paths.
    #[arg(long, env = "STORAGE_CONTENT_READ_VIEWS", value_delimiter = ',', value_parser = absolute_dir)]
    pub storage_content_read_views: Vec<PathBuf>,

    /// Additional private item-files trees to verify before publication.
    #[arg(long, env = "STORAGE_ITEM_FILES_READ_VIEWS", value_delimiter = ',', value_parser = absolute_dir)]
    pub storage_item_files_read_views: Vec<PathBuf>,

    /// Additional restricted evidence trees to verify. Requires STORAGE_REPORT_EVIDENCE_DIR.
    #[arg(long, env = "STORAGE_REPORT_EVIDENCE_READ_VIEWS", value_delimiter = ',', value_parser = absolute_dir)]
    pub storage_report_evidence_read_views: Vec<PathBuf>,

    /// Aggregate bytes per second for one publication check across all copies (default 8388608).
    #[arg(long, env = "STORAGE_READ_VIEW_MIN_BYTES_PER_SECOND")]
    pub storage_read_view_min_bytes_per_second: Option<NonZeroU64>,

    /// The upload scratch root in place of `<STORAGE_ROOT_FOLDER>/tmp`; absolute. Its spools
    /// keep their names (`content-uploads`, `worlds-uploads`, `item-videos`). On another
    /// filesystem than a blob tree, storing a spooled part copies it instead of linking.
    #[arg(long, env = "STORAGE_SCRATCH_DIR", value_parser = absolute_dir)]
    pub storage_scratch_dir: Option<PathBuf>,
}

impl StorageConfig {
    /// The same default for serving, workers and offline maintenance.
    pub fn requires_availability(&self, fleet: FleetTopology) -> bool {
        self.storage_require_available
            .unwrap_or_else(|| fleet.is_multi_instance())
    }

    /// The settings that chose the store's directories, for an error that names them.
    pub fn describe(&self) -> String {
        let mut out = format!("STORAGE_ROOT_FOLDER={}", self.storage_root_folder);
        for (name, dir) in [
            ("STORAGE_CONTENT_DIR", &self.storage_content_dir),
            ("STORAGE_ITEM_FILES_DIR", &self.storage_item_files_dir),
            (
                "STORAGE_REPORT_EVIDENCE_DIR",
                &self.storage_report_evidence_dir,
            ),
            ("STORAGE_SCRATCH_DIR", &self.storage_scratch_dir),
        ] {
            if let Some(dir) = dir {
                out.push_str(&format!(" {name}={}", dir.display()));
            }
        }
        for (name, views) in [
            (
                "STORAGE_CONTENT_READ_VIEWS",
                &self.storage_content_read_views,
            ),
            (
                "STORAGE_ITEM_FILES_READ_VIEWS",
                &self.storage_item_files_read_views,
            ),
            (
                "STORAGE_REPORT_EVIDENCE_READ_VIEWS",
                &self.storage_report_evidence_read_views,
            ),
        ] {
            if !views.is_empty() {
                let paths = views
                    .iter()
                    .map(|path| path.to_string_lossy())
                    .collect::<Vec<_>>();
                out.push_str(&format!(" {name}={}", paths.join(",")));
            }
        }
        out
    }
}

/// A directory override must be absolute: a relative one would follow the working directory
/// of whichever command opened the store.
fn absolute_dir(value: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value);
    if path.is_absolute() {
        Ok(path)
    } else {
        Err(format!("{value:?} is not an absolute path"))
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use crate::config::Config;

    fn parse(args: &[&str]) -> Result<Config, clap::Error> {
        let mut argv = vec!["x", "--database-url", "postgres:///catalyst"];
        argv.extend(args);
        Config::parse_for_tests(&argv)
    }

    #[test]
    fn no_directory_override_by_default() {
        let storage = parse(&[]).unwrap().node.storage;
        assert_eq!(storage.storage_root_folder, "/var/lib/catalyst/content");
        assert!(storage.storage_content_dir.is_none());
        assert!(storage.storage_item_files_dir.is_none());
        assert!(storage.storage_report_evidence_dir.is_none());
        assert!(storage.storage_scratch_dir.is_none());
        assert!(storage.storage_content_read_views.is_empty());
        assert!(storage.storage_item_files_read_views.is_empty());
        assert!(storage.storage_report_evidence_read_views.is_empty());
        assert!(storage.storage_read_view_min_bytes_per_second.is_none());
        assert_eq!(
            storage.describe(),
            "STORAGE_ROOT_FOLDER=/var/lib/catalyst/content"
        );
    }

    #[test]
    fn publication_views_are_lists_of_absolute_tree_roots() {
        let storage = Config::parse_env_for_tests([
            ("DATABASE_URL", "postgres:///catalyst"),
            (
                "STORAGE_CONTENT_READ_VIEWS",
                "/peer/content,/gateway/content",
            ),
            ("STORAGE_ITEM_FILES_READ_VIEWS", "/peer/items"),
            ("STORAGE_REPORT_EVIDENCE_DIR", "/writer/evidence"),
            ("STORAGE_REPORT_EVIDENCE_READ_VIEWS", "/peer/evidence"),
            ("STORAGE_READ_VIEW_MIN_BYTES_PER_SECOND", "4194304"),
        ])
        .unwrap()
        .node
        .storage;
        assert_eq!(
            storage.storage_content_read_views,
            [Path::new("/peer/content"), Path::new("/gateway/content")]
        );
        assert_eq!(
            storage.storage_item_files_read_views,
            [Path::new("/peer/items")]
        );
        assert_eq!(
            storage.storage_report_evidence_read_views,
            [Path::new("/peer/evidence")]
        );
        assert_eq!(
            storage
                .storage_read_view_min_bytes_per_second
                .unwrap()
                .get(),
            4 * 1024 * 1024
        );
        assert!(parse(&["--storage-read-view-min-bytes-per-second", "0"]).is_err());
        assert!(
            storage
                .describe()
                .contains("STORAGE_CONTENT_READ_VIEWS=/peer/content,/gateway/content")
        );
        for value in ["", "peer/content", "/valid,relative", "/valid,"] {
            assert!(
                parse(&["--storage-content-read-views", value]).is_err(),
                "{value:?}"
            );
        }
    }

    #[test]
    fn directory_overrides_are_absolute_paths() {
        let storage = parse(&[
            "--storage-content-dir",
            "/shared/content",
            "--storage-item-files-dir",
            "/shared/item-files",
            "--storage-report-evidence-dir",
            "/shared/report-evidence",
            "--storage-scratch-dir",
            "/local/scratch",
        ])
        .unwrap()
        .node
        .storage;
        assert_eq!(
            storage.storage_content_dir.as_deref(),
            Some(Path::new("/shared/content"))
        );
        assert_eq!(
            storage.storage_item_files_dir.as_deref(),
            Some(Path::new("/shared/item-files"))
        );
        assert_eq!(
            storage.storage_scratch_dir.as_deref(),
            Some(Path::new("/local/scratch"))
        );
        assert_eq!(
            storage.describe(),
            "STORAGE_ROOT_FOLDER=/var/lib/catalyst/content \
             STORAGE_CONTENT_DIR=/shared/content \
             STORAGE_ITEM_FILES_DIR=/shared/item-files \
             STORAGE_REPORT_EVIDENCE_DIR=/shared/report-evidence \
             STORAGE_SCRATCH_DIR=/local/scratch"
        );
        assert_eq!(
            storage.storage_report_evidence_dir.as_deref(),
            Some(Path::new("/shared/report-evidence"))
        );
        for flag in [
            "--storage-content-dir",
            "--storage-item-files-dir",
            "--storage-report-evidence-dir",
            "--storage-scratch-dir",
        ] {
            for value in ["contents", "./scratch", ""] {
                assert!(parse(&[flag, value]).is_err(), "{flag} {value:?}");
            }
        }
    }

    /// The variables reach the same settings as the flags.
    #[test]
    fn directory_overrides_read_their_variables() {
        let storage = Config::parse_env_for_tests([
            ("DATABASE_URL", "postgres:///catalyst"),
            ("STORAGE_ROOT_FOLDER", "/srv/node"),
            ("STORAGE_CONTENT_DIR", "/shared/content"),
            ("STORAGE_ITEM_FILES_DIR", "/shared/item-files"),
            ("STORAGE_REPORT_EVIDENCE_DIR", "/shared/report-evidence"),
            ("STORAGE_SCRATCH_DIR", "/local/scratch"),
        ])
        .unwrap()
        .node
        .storage;
        assert_eq!(storage.storage_root_folder, "/srv/node");
        assert_eq!(
            storage.storage_content_dir.as_deref(),
            Some(Path::new("/shared/content"))
        );
        assert_eq!(
            storage.storage_item_files_dir.as_deref(),
            Some(Path::new("/shared/item-files"))
        );
        assert_eq!(
            storage.storage_scratch_dir.as_deref(),
            Some(Path::new("/local/scratch"))
        );
    }
}
