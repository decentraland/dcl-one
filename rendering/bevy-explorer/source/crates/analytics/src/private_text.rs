//! Text a desktop crash report may carry: the credentials `perf_output::scrub` knows replaced, and
//! the user's home folder, which names them, written `~`.

use std::{
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::OnceLock,
};

use perf_output::scrub::credentials;

use crate::crash::truncate;

/// `text` with its credentials replaced and the home folder written `~`.
pub(crate) fn private(text: &str) -> String {
    let text = credentials(text);
    match home_dir() {
        Some(home) => without_home(&text, home),
        None => text.into_owned(),
    }
}

/// The user's home folder, when it is long enough to name only itself.
pub(crate) fn home_dir() -> Option<&'static str> {
    static HOME: OnceLock<Option<String>> = OnceLock::new();
    HOME.get_or_init(|| {
        std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .ok()
            .map(|home| home.trim_end_matches(['/', '\\']).to_owned())
            .filter(|home| home.len() >= 4)
    })
    .as_deref()
}

/// `text` with `home` written `~`: as written, as `Debug` escapes a Windows path, and with forward
/// slashes (a `file://` URL, a path Rust or CEF joined that way); in any case on Windows.
pub(crate) fn without_home(text: &str, home: &str) -> String {
    let home = home.trim_end_matches(['/', '\\']);
    let mut text = text.to_owned();
    for form in [
        home.to_owned(),
        home.replace('\\', "\\\\"),
        home.replace('\\', "/"),
    ] {
        text = replace_path(&text, &form, cfg!(windows));
    }
    text
}

fn replace_path(text: &str, path: &str, any_case: bool) -> String {
    if !any_case {
        return text.replace(path, "~");
    }
    // ASCII lowering keeps every byte offset of `text`
    let lowered = text.to_ascii_lowercase();
    let path = path.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for (at, _) in lowered.match_indices(&path) {
        if at < copied {
            continue;
        }
        out.push_str(&text[copied..at]);
        out.push('~');
        copied = at + path.len();
    }
    out.push_str(&text[copied..]);
    out
}

/// The longest line of a log tail: the scrubber's work grows with a line's length, and a panic's
/// report scrubs its tail on the panicking thread.
const MAX_LINE_BYTES: usize = 8 * 1024;

/// The whole lines in the last `bytes` of a log as it stands when this opens it (other threads may
/// still be writing), each cut to [`MAX_LINE_BYTES`] and made [`private`]: a line cut at the start
/// could hide a credential's name from the scrubber, one cut at the end only drops text.
pub(crate) fn log_tail(log: &Path, bytes: u64) -> Option<String> {
    let mut file = std::fs::File::open(log).ok()?;
    let len = file.metadata().ok()?.len();
    // from the byte before the tail, so a tail that starts a line keeps it: the cut below then
    // drops only that byte's line
    let start = len.saturating_sub(bytes).saturating_sub(1);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buffer = Vec::new();
    file.take(len - start).read_to_end(&mut buffer).ok()?;
    if start > 0 {
        let first_line_end = buffer
            .iter()
            .position(|&b| b == b'\n')
            .map_or(buffer.len(), |at| at + 1);
        buffer.drain(..first_line_end);
    }
    let mut text = String::with_capacity(buffer.len());
    for line in String::from_utf8_lossy(&buffer).lines() {
        let mut line = line.to_owned();
        truncate(&mut line, MAX_LINE_BYTES);
        text.push_str(&private(&line));
        text.push('\n');
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    // The home folder is written `~` as written, as `Debug` escapes a Windows path, and in any
    // case where paths ignore it.
    #[test]
    fn the_home_folder_is_written_as_a_tilde() {
        assert_eq!(
            without_home(
                "config file loaded from \"/home/ada/.config/x\"",
                "/home/ada/"
            ),
            "config file loaded from \"~/.config/x\""
        );
        assert_eq!(
            replace_path(
                r#"loaded from "C:\\Users\\Ada\\x""#,
                r"C:\\Users\\Ada",
                false
            ),
            r#"loaded from "~\\x""#
        );
        assert_eq!(
            replace_path("C:\\USERS\\ADA\\x", "c:\\users\\ada", true),
            "~\\x"
        );
        assert_eq!(
            without_home("file:///C:/Users/Ada/x", r"C:\Users\Ada"),
            "file:///~/x"
        );
    }

    // The tail starts at a whole line, and every line is cut to its bound and loses its credentials.
    #[test]
    fn a_log_tail_starts_at_a_whole_line() {
        let dir = std::env::temp_dir().join(format!("private_text_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("run.log");
        std::fs::write(
            &log,
            "first {\"privateKey\":\"0xkey\"}\nsecond signature=\"0xsig\"\nthird\n",
        )
        .unwrap();
        let tail = log_tail(&log, 40).unwrap();
        assert!(!tail.contains("first"));
        assert!(tail.starts_with("second signature=\"REDACTED\"\n"));
        assert!(tail.ends_with("third\n"));
        // a tail that starts exactly at a line keeps it
        let len = std::fs::metadata(&log).unwrap().len();
        assert!(log_tail(
            &log,
            len - "first {\"privateKey\":\"0xkey\"}\n".len() as u64
        )
        .unwrap()
        .starts_with("second "));
        // a long line is cut before it is scrubbed
        std::fs::write(&log, format!("{}\n", "x".repeat(3 * MAX_LINE_BYTES))).unwrap();
        assert_eq!(log_tail(&log, 1 << 20).unwrap().len(), MAX_LINE_BYTES + 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
