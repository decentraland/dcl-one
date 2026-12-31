//! The bake failure quarantine: an archive whose bake fails `max_failures`
//! times in a row is not baked again for `quarantine_secs` (a poison tile
//! must not hold the one-slot queue forever); a success clears its counter.
//! Another key of its tile, the same place with other scenes, has its own.
//! Persisted as JSON beside the store so a restart keeps it; every process
//! serving the store rereads the file when it changes (the baker writes it,
//! the others read it).

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::imposters::key::ImposterKey;

#[derive(Default, Serialize, Deserialize, Clone)]
struct QuarantineState {
    keys: HashMap<String, Entry>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
pub struct Entry {
    pub failures: u32,
    pub until: u64,
}

pub struct Quarantine {
    path: PathBuf,
    max_failures: u32,
    quarantine_secs: u64,
    state: Mutex<Loaded>,
}

#[derive(Default)]
struct Loaded {
    state: QuarantineState,
    modified: Option<SystemTime>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

impl Quarantine {
    pub fn load(path: PathBuf, max_failures: u32, quarantine_secs: u64) -> Self {
        Self {
            path,
            max_failures,
            quarantine_secs,
            state: Mutex::new(Loaded::default()),
        }
    }

    /// The state as the file holds it, reread when its mtime moved.
    fn current(&self) -> parking_lot::MutexGuard<'_, Loaded> {
        let mut loaded = self.state.lock();
        let modified = std::fs::metadata(&self.path)
            .and_then(|m| m.modified())
            .ok();
        if modified != loaded.modified {
            loaded.state = std::fs::read(&self.path)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default();
            loaded.modified = modified;
        }
        loaded
    }

    pub fn is_quarantined(&self, archive: &ImposterKey) -> bool {
        let loaded = self.current();
        loaded
            .state
            .keys
            .get(&archive.rel())
            .map(|entry| entry.until > now_secs())
            .unwrap_or(false)
    }

    pub fn record_failure(&self, archive: &ImposterKey) {
        let mut loaded = self.current();
        {
            let entry = loaded.state.keys.entry(archive.rel()).or_insert(Entry {
                failures: 0,
                until: 0,
            });
            entry.failures += 1;
            if entry.failures >= self.max_failures {
                entry.until = now_secs() + self.quarantine_secs;
            }
        }
        self.persist(&mut loaded);
    }

    pub fn record_success(&self, archive: &ImposterKey) {
        let mut loaded = self.current();
        if loaded.state.keys.remove(&archive.rel()).is_some() {
            self.persist(&mut loaded);
        }
    }

    pub fn entries(&self) -> Vec<(String, Entry)> {
        let now = now_secs();
        let loaded = self.current();
        let mut entries: Vec<_> = loaded
            .state
            .keys
            .iter()
            .filter(|(_, entry)| entry.until > now)
            .map(|(key, entry)| (key.clone(), *entry))
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        entries
    }

    fn persist(&self, loaded: &mut Loaded) {
        let Ok(bytes) = serde_json::to_vec_pretty(&loaded.state) else {
            return;
        };
        let tmp = self.path.with_extension("json.tmp");
        if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, &self.path).is_ok() {
            loaded.modified = std::fs::metadata(&self.path)
                .and_then(|m| m.modified())
                .ok();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filecache::tests::tempdir;

    /// The archive of a tile in version 1 under key 1.
    fn archive(level: u8, x: i32, y: i32) -> ImposterKey {
        ImposterKey::new(1, level, x, y, 1).unwrap()
    }

    #[test]
    fn quarantines_after_max_failures() {
        let dir = tempdir("bake-quarantine");
        let path = dir.0.join("quarantine.json");
        let q = Quarantine::load(path, 3, 86400);
        let baked = archive(0, 5, -3);
        q.record_failure(&baked);
        q.record_failure(&baked);
        assert!(!q.is_quarantined(&baked));
        q.record_failure(&baked);
        assert!(q.is_quarantined(&baked));
        let entries = q.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].0, baked.rel());
        assert_eq!(entries[0].1.failures, 3);
        let redeployed = ImposterKey::new(1, 0, 5, -3, 2).unwrap();
        assert!(!q.is_quarantined(&redeployed), "other scenes at the tile");
    }

    #[test]
    fn success_clears_counter() {
        let dir = tempdir("bake-quarantine");
        let path = dir.0.join("quarantine.json");
        let q = Quarantine::load(path, 2, 86400);
        let baked = archive(1, 2, 4);
        q.record_failure(&baked);
        q.record_failure(&baked);
        assert!(q.is_quarantined(&baked));
        q.record_success(&baked);
        assert!(!q.is_quarantined(&baked));
        assert!(q.entries().is_empty());
    }

    #[test]
    fn ttl_expires() {
        let dir = tempdir("bake-quarantine");
        let path = dir.0.join("quarantine.json");
        let q = Quarantine::load(path, 1, 0);
        let baked = archive(0, 0, 0);
        q.record_failure(&baked);
        assert!(!q.is_quarantined(&baked));
        assert!(q.entries().is_empty());
    }

    #[test]
    fn entries_lists_only_active_quarantines() {
        let dir = tempdir("bake-quarantine");
        let path = dir.0.join("quarantine.json");
        let q = Quarantine::load(path, 2, 86400);
        let below = archive(1, 0, 0);
        let poisoned = archive(0, 3, 3);
        q.record_failure(&below);
        q.record_failure(&poisoned);
        q.record_failure(&poisoned);
        let entries = q.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].0, poisoned.rel());
        assert_eq!(entries[0].1.failures, 2);
    }

    #[test]
    fn persists_across_boots() {
        let dir = tempdir("bake-quarantine");
        let path = dir.0.join("quarantine.json");
        let baked = archive(2, -4, 8);
        {
            let q = Quarantine::load(path.clone(), 2, 86400);
            q.record_failure(&baked);
            q.record_failure(&baked);
            assert!(q.is_quarantined(&baked));
        }
        let q = Quarantine::load(path, 2, 86400);
        assert!(q.is_quarantined(&baked));
        assert_eq!(q.entries()[0].1.failures, 2);
    }
}
