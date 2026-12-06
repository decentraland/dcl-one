//! Web keeps content in `web_cache`: there is no disk cache, and these write and read nothing.

use super::*;

#[derive(Default)]
pub(super) struct CacheWriter;

pub(super) struct TrimGuard;

impl CacheWriter {
    pub(super) fn close_for_trim(&self) -> TrimGuard {
        TrimGuard
    }

    pub(super) fn is_own_staging(&self, _file_name: &std::ffi::OsStr) -> bool {
        false
    }

    pub(super) fn pending_bytes(&self, _key: &str) -> Option<SharedBytes> {
        None
    }

    pub(super) fn stats(&self) -> CacheWriterStats {
        CacheWriterStats::default()
    }
}

impl IpfsIo {
    pub async fn cache_bytes(&self, _key: &str, _data: &[u8]) -> anyhow::Result<bool> {
        Ok(false)
    }
}
