//! The operator's quarantine list for `catalyst bvimposters quarantine`: a
//! file of keys (`v{version}/{level}/{x},{y}.{key}[.zip]` per line, `#`
//! comments) whose
//! stored zips are bad (a broken bake); `apply` moves the listed entries
//! already on disk into `quarantined/`, so the next request misses and bakes
//! the tile again.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use super::key::{ImposterKey, parse_zip_request};
use crate::filecache::FileCache;

pub struct QuarantineList {
    path: PathBuf,
    keys: HashSet<ImposterKey>,
}

#[derive(Default, Debug)]
pub struct ApplyCounts {
    pub renamed: usize,
    pub absent: usize,
    pub errors: usize,
}

pub fn parse_line(line: &str) -> Option<ImposterKey> {
    let (version, rest) = line.split_once('/')?;
    let (level, rest) = rest.split_once('/')?;
    let file = if rest.ends_with(".zip") {
        rest.to_string()
    } else {
        format!("{rest}.zip")
    };
    parse_zip_request(version, level, &file)
}

impl QuarantineList {
    pub fn load(path: PathBuf) -> Self {
        let mut keys = HashSet::new();
        let mut invalid = 0usize;
        if let Ok(text) = std::fs::read_to_string(&path) {
            for line in text.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                match parse_line(trimmed) {
                    Some(key) => {
                        keys.insert(key);
                    }
                    None => invalid += 1,
                }
            }
        }
        if invalid > 0 {
            tracing::warn!(path = %path.display(), invalid, "quarantine list has unparseable lines");
        }
        Self { path, keys }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub fn contains(&self, key: &ImposterKey) -> bool {
        self.keys.contains(key)
    }

    pub fn keys(&self) -> impl Iterator<Item = &ImposterKey> {
        self.keys.iter()
    }
}

pub fn apply(store: &FileCache, list: &QuarantineList) -> ApplyCounts {
    let mut counts = ApplyCounts::default();
    let mut keys: Vec<_> = list.keys().collect();
    keys.sort_by_key(|key| (key.version, key.tile.level, key.tile.x, key.tile.y, key.key));
    for key in keys {
        match store.quarantine_entry(&key.rel()) {
            Ok(true) => counts.renamed += 1,
            Ok(false) => counts.absent += 1,
            Err(e) => {
                tracing::warn!(key = %key.rel(), error = %e, "quarantine rename failed");
                counts.errors += 1;
            }
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filecache::tests::tempdir;

    const K: &str = "0123456789abcdef0123456789abcdef";
    const KEY: u128 = 0x0123_4567_89ab_cdef_0123_4567_89ab_cdef;

    #[test]
    fn parses_lines_with_and_without_zip_suffix() {
        let key = parse_line(&format!("v1/0/0,100.{K}.zip")).unwrap();
        assert_eq!(
            (key.version, key.tile.level, key.tile.x, key.tile.y),
            (1, 0, 0, 100)
        );
        assert_eq!(key.key, KEY);
        assert_eq!(
            parse_line(&format!("v2/2/-64,-128.{K}")).unwrap().version,
            2
        );
    }

    #[test]
    fn rejects_invalid_lines() {
        assert!(parse_line(&format!("v1/6/0,0.{K}.zip")).is_none());
        assert!(parse_line("v1/0/0,100.00000000000000000000000000000000.zip").is_none());
        assert!(parse_line(&format!("v1/1/1,0.{K}.zip")).is_none());
        assert!(
            parse_line(&format!("0/0,100.{K}.zip")).is_none(),
            "no version"
        );
        assert!(parse_line("v1/0/0,100.42.zip").is_none(), "a 32-bit key");
        assert!(parse_line("nonsense").is_none());
    }

    #[test]
    fn loads_file_skipping_comments_and_blanks() {
        let dir = tempdir("qlist");
        let path = dir.0.join("list.txt");
        std::fs::write(
            &path,
            format!("# header\n\nv1/0/0,100.{K}.zip\nv1/1/-2,4.{K}\nbad line\nv1/0/0,100.{K}\n"),
        )
        .unwrap();
        let list = QuarantineList::load(path);
        assert_eq!(list.len(), 2);
        assert!(list.contains(&ImposterKey::new(1, 0, 0, 100, KEY).unwrap()));
        assert!(list.contains(&ImposterKey::new(1, 1, -2, 4, KEY).unwrap()));
        assert!(!list.contains(&ImposterKey::new(1, 0, 0, 100, 1).unwrap()));
    }

    #[test]
    fn missing_file_is_empty() {
        let dir = tempdir("qlist-missing");
        let list = QuarantineList::load(dir.0.join("nope.txt"));
        assert!(list.is_empty());
    }

    #[test]
    fn apply_renames_present_and_counts_absent() {
        let dir = tempdir("qlist-apply");
        let store = FileCache::new(dir.0.join("root"), u64::MAX);
        store.init().unwrap();
        let present = ImposterKey::new(1, 0, 0, 100, KEY).unwrap();
        let path = store.path(&present.rel()).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"zipbytes").unwrap();
        let list_path = dir.0.join("list.txt");
        std::fs::write(
            &list_path,
            format!("v1/0/0,100.{K}.zip\nv1/3/8,-16.{K}.zip\n"),
        )
        .unwrap();
        let list = QuarantineList::load(list_path);
        let counts = apply(&store, &list);
        assert_eq!((counts.renamed, counts.absent, counts.errors), (1, 1, 0));
        assert!(!path.exists());
        assert!(store.quarantined_dir().join(present.rel()).exists());
    }
}
