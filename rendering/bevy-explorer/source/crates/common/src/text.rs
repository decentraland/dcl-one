//! Text that someone else wrote (a peer, a scene), as the engine shows it on one line.

/// Whether a character would break the line it stands in or reorder it: a control character,
/// a line or paragraph separator, or a bidirectional mark, embedding, override or isolate.
pub fn is_escaped_format_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{2028}' | '\u{2029}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{061C}'
        )
}

/// A character as it stands on one line: a control character is a space.
pub fn one_line(c: char) -> char {
    if c.is_control() {
        ' '
    } else {
        c
    }
}

/// `text` at most `max` characters long, each as `on_one_line` makes it, ending in an ellipsis
/// when cut. What a peer sends is bounded with it, before any of it is laid out.
pub fn capped(text: &str, max: usize, on_one_line: impl Fn(char) -> char) -> String {
    let mut chars = text.chars().map(on_one_line);
    let mut capped = chars.by_ref().take(max).collect::<String>();
    if chars.next().is_some() {
        capped.truncate(capped.trim_end().len());
        capped.push('…');
    }
    capped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_cut_to_its_cap_on_one_line() {
        assert_eq!(capped("hello", 5, one_line), "hello");
        assert_eq!(capped("hello there", 5, one_line), "hello…");
        assert_eq!(capped("hello there", 6, one_line), "hello…");
        // characters, not bytes
        assert_eq!(capped("名前😀名前", 3, one_line), "名前😀…");
        assert_eq!(capped("one\ntwo\r\nthree", 100, one_line), "one two  three");
        let long = capped(&"😀\n".repeat(5000), 100, one_line);
        assert_eq!(long.chars().count(), 100);
        assert!(!long.contains('\n'));
    }
}
