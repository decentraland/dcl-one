use std::{path::Path, sync::Arc};

use anyhow::{anyhow, Context};
use ipfs::IpfsIo;

/// The asset cache as the processor reads and replaces it. Both go through [`IpfsIo`]: a
/// download's bytes are in the cache before their disk write ends, and a processed copy
/// written here is not replaced by that write.
pub(crate) struct CacheFiles(Arc<IpfsIo>);

impl CacheFiles {
    pub fn new(ipfs: Arc<IpfsIo>) -> Self {
        Self(ipfs)
    }

    /// The bytes of the cache entry at `filename`, and its key.
    pub async fn read_file(&self, filename: &str) -> Result<(Vec<u8>, String), anyhow::Error> {
        let root = self.0.cache_path().context("no asset cache")?;
        let key = Path::new(filename)
            .strip_prefix(root)?
            .to_str()
            .context("the cache key is not utf-8")?
            .to_owned();
        let bytes = self
            .0
            .read_cached(&key)
            .await?
            .ok_or_else(|| anyhow!("`{key}` is not cached"))?;
        Ok((bytes, key))
    }

    /// Fails when the cache did not take the copy, as after the exit closed it.
    pub async fn write_file(&self, key: &str, data: &[u8]) -> Result<(), anyhow::Error> {
        anyhow::ensure!(
            self.0.cache_bytes(key, data).await?,
            "the asset cache is closed"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::asset::io::file::FileAssetReader;
    use std::{
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "image-cache-files-{tag}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_cache_entry_is_read_and_replaced_through_the_asset_cache() {
        let temp = TempDir::new("roundtrip");
        let dir = &temp.0;
        let ipfs = Arc::new(IpfsIo::new(
            false,
            Box::new(FileAssetReader::new(dir)),
            Some(dir.clone()),
            Default::default(),
            1,
            tokio::sync::mpsc::unbounded_channel().0,
        ));
        let files = CacheFiles::new(ipfs.clone());
        let entry = dir.join("entry");
        bevy::tasks::block_on(async {
            ipfs.cache_bytes("entry", b"raw").await.unwrap();
            let (bytes, key) = files.read_file(entry.to_str().unwrap()).await.unwrap();
            assert_eq!((bytes.as_slice(), key.as_str()), (&b"raw"[..], "entry"));

            files.write_file(&key, b"processed").await.unwrap();
            assert_eq!(std::fs::read(&entry).unwrap(), b"processed");
            assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1);

            // only an entry of the cache folder is read
            let missing = dir.join("missing");
            assert!(files.read_file(missing.to_str().unwrap()).await.is_err());
            let outside = std::env::temp_dir().join("entry");
            assert!(files.read_file(outside.to_str().unwrap()).await.is_err());

            // a copy that the closed cache does not take is not a written copy
            ipfs.trim_cache(u64::MAX);
            assert!(files.write_file(&key, b"late").await.is_err());
            assert_eq!(std::fs::read(&entry).unwrap(), b"processed");
        });
    }
}
