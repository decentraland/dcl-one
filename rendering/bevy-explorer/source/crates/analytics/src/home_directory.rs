//! The player's home directory written as `~`: its path names their OS account.

/// `text` with every path under the player's home directory starting with `~`.
pub(crate) fn hide_home_directory(text: String) -> String {
    match home_directory() {
        Some(home) => without_home(&text, &home, cfg!(windows)),
        None => text,
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn home_directory() -> Option<String> {
    std::env::home_dir().and_then(|home| home.to_str().map(str::to_owned))
}

/// The web has no home directory to leak.
#[cfg(target_arch = "wasm32")]
fn home_directory() -> Option<String> {
    None
}

/// `text` with `home` written `~`: as it is, as `Debug` prints it (each backslash doubled) and with
/// forward slashes (a `file://` URL). A longer name `home` is a prefix of stays whole.
fn without_home(text: &str, home: &str, any_case: bool) -> String {
    let home = home.trim_end_matches(['/', '\\']);
    if home.is_empty() {
        return text.to_owned();
    }
    let mut text = replace_path(text, home, any_case);
    if home.contains('\\') {
        for form in [home.replace('\\', "\\\\"), home.replace('\\', "/")] {
            text = replace_path(&text, &form, any_case);
        }
    }
    text
}

fn replace_path(text: &str, path: &str, any_case: bool) -> String {
    // lowering ASCII keeps every byte offset of `text`
    let (searched, path) = match any_case {
        true => (text.to_ascii_lowercase(), path.to_ascii_lowercase()),
        false => (text.to_owned(), path.to_owned()),
    };
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for (at, _) in searched.match_indices(&path) {
        let end = at + path.len();
        let longer_name = text[end..]
            .chars()
            .next()
            .is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'));
        if longer_name {
            continue;
        }
        out.push_str(&text[copied..at]);
        out.push('~');
        copied = end;
    }
    out.push_str(&text[copied..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_under_home_starts_with_a_tilde() {
        let text = "cache folder \"/home/jane/.cache/dcl\"\nhome /home/jane\nother /home/janet/x\n";
        assert_eq!(
            without_home(text, "/home/jane/", false),
            "cache folder \"~/.cache/dcl\"\nhome ~\nother /home/janet/x\n"
        );
        assert_eq!(without_home(text, "/", false), text);
        assert_eq!(
            without_home("/HOME/JANE/x", "/home/jane", false),
            "/HOME/JANE/x"
        );
    }

    #[test]
    fn a_windows_home_is_hidden_in_every_spelling() {
        let text = concat!(
            r#"cache "C:\\Users\\jane\\AppData" downloaded C:\Users\jane\a.zip "#,
            r"realm file://C:/Users/jane/scene c:\users\JANE\b.zip C:\Users\janet\c.zip"
        );
        assert_eq!(
            without_home(text, r"C:\Users\jane", true),
            concat!(
                r#"cache "~\\AppData" downloaded ~\a.zip "#,
                r"realm file://~/scene ~\b.zip C:\Users\janet\c.zip"
            )
        );
    }
}
