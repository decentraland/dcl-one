pub async fn read_file(filename: &str) -> Result<(Vec<u8>, String), anyhow::Error> {
    Ok((std::fs::read(filename)?, filename.to_owned()))
}

/// Replaces the cache entry whole or not at all: it is filed under the hash of the bytes it was
/// processed from, so nothing later could tell a damaged one from a processed one.
pub async fn write_file(filename: &str, data: &[u8]) -> Result<(), anyhow::Error> {
    Ok(ipfs::publish_cache_file(filename.as_ref(), data).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::tasks::block_on;
    use std::{io::Read, path::PathBuf};

    const OLD: &[u8] = &[1; 65536];
    const NEW: &[u8] = &[2; 65536];

    /// A folder of its own with one cache entry in it, which holds `OLD`.
    fn cache_entry(label: &str) -> (PathBuf, String) {
        let dir = std::env::temp_dir().join(format!(
            "native-fs-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let entry = dir.join("entry");
        std::fs::write(&entry, OLD).unwrap();
        (dir, entry.to_str().unwrap().to_owned())
    }

    /// Checks that `dir` holds its entry alone, with these bytes, and removes it.
    #[track_caller]
    fn assert_holds_only(dir: PathBuf, bytes: &[u8]) {
        let held = std::fs::read(dir.join("entry")).unwrap();
        assert!(
            held == bytes,
            "the entry holds {} bytes, first {:?}",
            held.len(),
            held.first()
        );
        std::fs::remove_file(dir.join("entry")).unwrap();
        // refuses a folder with a staging file left in it
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn a_write_replaces_the_entry_and_a_reader_that_has_it_open_reads_the_old_one_whole() {
        let (dir, entry) = cache_entry("reader");
        let mut reader = std::fs::File::open(&entry).unwrap();
        block_on(write_file(&entry, NEW)).unwrap();
        let mut read = Vec::new();
        reader.read_to_end(&mut read).unwrap();
        assert!(read == OLD, "the reader's file changed under it");
        drop(reader);
        assert_holds_only(dir, NEW);
    }

    /// The write stops part-way, as on a full disk: a file size limit cuts it off.
    #[cfg(unix)]
    #[test]
    fn a_write_that_runs_out_of_room_keeps_the_entry() {
        const CHILD: &str = "DCL_IMAGE_PROCESSING_TEST_LIMITED_ENTRY";
        if let Ok(entry) = std::env::var(CHILD) {
            assert!(block_on(write_file(&entry, NEW)).is_err());
            return;
        }
        let (dir, entry) = cache_entry("limited");
        // the limit holds for a whole process, so a child runs this test under it
        let child = std::process::Command::new("sh")
            .args(["-c", "trap '' XFSZ; ulimit -f 8; exec \"$0\" \"$@\""])
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "processor::native_fs::tests::a_write_that_runs_out_of_room_keeps_the_entry",
            ])
            .env(CHILD, &entry)
            .output()
            .unwrap();
        // a child whose test has another name runs none and succeeds
        let ran = String::from_utf8_lossy(&child.stdout).contains("1 passed");
        assert!(child.status.success() && ran, "{child:?}");
        assert_holds_only(dir, OLD);
    }

    /// Another program holds the entry locked and shares neither writes nor its replacement.
    #[cfg(windows)]
    #[test]
    fn a_write_that_another_program_blocks_keeps_the_entry() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ_WRITE: u32 = 1 | 2;

        let (dir, entry) = cache_entry("blocked");
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ_WRITE)
            .open(&entry)
            .unwrap();
        holder.lock().unwrap();
        assert!(block_on(write_file(&entry, NEW)).is_err());
        drop(holder);
        assert_holds_only(dir, OLD);
    }
}
