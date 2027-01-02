use std::path::{Path, PathBuf};

use bevy::tasks::block_on;

/// The local copy of the video file at `url`, downloaded into `folder` when there is none yet. A
/// copy that is there plays as it is, for good, so only a whole video may become one.
pub(super) fn cached_video(folder: &Path, url: &str) -> Result<PathBuf, anyhow::Error> {
    let local_path = folder.join(urlencoding::encode(url).as_ref());
    let is_cached = || std::fs::File::open(&local_path).is_ok();
    if !is_cached() {
        // A blocking download on the decoder thread; the shared builder makes async clients.
        #[allow(clippy::disallowed_methods)]
        let resp = reqwest::blocking::get(url)?.error_for_status()?;
        let data = resp.bytes()?;
        std::fs::create_dir_all(folder)?;
        let published = block_on(ipfs::publish_cache_file(&local_path, &data));
        // Another player may have published the video meanwhile. On Windows its decoder keeps the
        // file from being replaced, and either copy will do.
        if !is_cached() {
            published?;
        }
    }
    Ok(local_path)
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};

    use super::*;

    const VIDEO: &[u8] = &[1; 65536];

    /// A folder of its own, not created yet.
    fn folder(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "video-cache-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    /// Answers one request per status with it and `VIDEO`, and returns the server's address.
    fn serve(statuses: &'static [&'static str]) -> String {
        serve_after(|| (), statuses)
    }

    /// [`serve`], which runs `before` between the first request and its answer.
    fn serve_after(
        before: impl FnOnce() + Send + 'static,
        statuses: &'static [&'static str],
    ) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let mut before = Some(before);
            for status in statuses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                if let Some(before) = before.take() {
                    before();
                }
                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    VIDEO.len()
                );
                stream.write_all(head.as_bytes()).unwrap();
                // a client that refuses the status may hang up before the body
                let _ = stream.write_all(VIDEO);
            }
        });
        address
    }

    /// Checks that `folder` holds these files alone and removes it.
    #[track_caller]
    fn assert_holds_only(folder: PathBuf, files: &[&Path]) {
        for file in files {
            std::fs::remove_file(file).unwrap();
        }
        // refuses a folder with anything left in it
        std::fs::remove_dir(folder).unwrap();
    }

    #[test]
    fn an_error_response_is_not_kept_as_the_video() {
        let folder = folder("status");
        let url = serve(&["404 Not Found", "200 OK"]) + "/video.mp4";
        assert!(cached_video(&folder, &url).is_err());
        let video = cached_video(&folder, &url).unwrap();
        assert!(std::fs::read(&video).unwrap() == VIDEO);
        assert_holds_only(folder, &[&video]);
    }

    /// Two players start the same video: the one that downloads it last leaves alone the file the
    /// other already plays, which its decoder shares with writers, not with a replacement.
    #[test]
    fn a_video_that_another_player_opened_meanwhile_stays_whole_for_both() {
        const OTHERS: &[u8] = &[2; 65536];
        let folder = folder("two-players");
        std::fs::create_dir(&folder).unwrap();
        let (opened, player) = std::sync::mpsc::channel();
        let (send_url, url) = std::sync::mpsc::channel::<String>();
        let other_players = folder.clone();
        let address = serve_after(
            move || {
                let url = url.recv().unwrap();
                let path = other_players.join(urlencoding::encode(&url).as_ref());
                std::fs::write(&path, OTHERS).unwrap();
                let mut options = std::fs::OpenOptions::new();
                #[cfg(windows)]
                std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, 1 | 2);
                opened.send(options.read(true).open(path).unwrap()).unwrap();
            },
            &["200 OK"],
        );
        let url = address + "/video.mp4";
        send_url.send(url.clone()).unwrap();

        let video = cached_video(&folder, &url).unwrap();
        let mut played = Vec::new();
        let mut player = player.recv().unwrap();
        player.read_to_end(&mut played).unwrap();
        assert!(played == OTHERS, "the other player's file changed under it");
        let held = std::fs::read(&video).unwrap();
        assert!(held == OTHERS || held == VIDEO);
        drop(player);
        assert_holds_only(folder, &[&video]);
    }

    /// A preview server names a file by its encoded path, so the name can take all the room a
    /// file name has.
    #[test]
    fn a_video_with_the_longest_name_a_file_can_have_is_kept() {
        let folder = folder("long-name");
        let address = serve(&["200 OK"]);
        let room = 255 - urlencoding::encode(&address).len() - "%2F".len();
        let url = format!("{address}/{}", "a".repeat(room));
        let video = cached_video(&folder, &url).unwrap();
        assert!(std::fs::read(&video).unwrap() == VIDEO);
        assert_holds_only(folder, &[&video]);
    }

    /// The write stops part-way, as on a full disk: a file size limit cuts it off.
    #[cfg(unix)]
    #[test]
    fn a_download_that_runs_out_of_room_leaves_no_file() {
        const CHILD: &str = "DCL_MEDIA_TEST_LIMITED_FOLDER";
        if let Some(folder) = std::env::var_os(CHILD) {
            let url = serve(&["200 OK"]) + "/video.mp4";
            assert!(cached_video(folder.as_ref(), &url).is_err());
            return;
        }
        let folder = folder("limited");
        // the limit holds for a whole process, so a child runs this test under it
        let child = std::process::Command::new("sh")
            .args(["-c", "trap '' XFSZ; ulimit -f 8; exec \"$0\" \"$@\""])
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "ffmpeg::video_cache::tests::a_download_that_runs_out_of_room_leaves_no_file",
            ])
            .env(CHILD, &folder)
            .output()
            .unwrap();
        // a child whose test has another name runs none and succeeds
        let ran = String::from_utf8_lossy(&child.stdout).contains("1 passed");
        assert!(child.status.success() && ran, "{child:?}");
        assert_holds_only(folder, &[]);
    }

    /// Another program holds the file locked and shares neither its reading nor its replacement.
    #[cfg(windows)]
    #[test]
    fn a_download_that_another_program_blocks_keeps_the_file() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_WRITE: u32 = 2;
        const OLD: &[u8] = &[3; 65536];

        let folder = folder("blocked");
        std::fs::create_dir(&folder).unwrap();
        let url = serve(&["200 OK"]) + "/video.mp4";
        let video = folder.join(urlencoding::encode(&url).as_ref());
        std::fs::write(&video, OLD).unwrap();
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_WRITE)
            .open(&video)
            .unwrap();
        holder.lock().unwrap();
        assert!(cached_video(&folder, &url).is_err());
        drop(holder);
        let held = std::fs::read(&video).unwrap();
        assert!(held == OLD, "the file holds {} bytes", held.len());
        assert_holds_only(folder, &[&video]);
    }
}
