//! A scene's `tsconfig.json` and TypeScript 7, in two parts.
//!
//! The scene's own file is edited for what it sets itself and TypeScript 7
//! no longer takes ([`correction`]): the creator's editor reads that file.
//! Only that one file of the scene is ever written, and only when an edit is
//! due. What a file it extends sets, such as the `tsconfig.ecs7.json` of an
//! installed `@dcl/sdk`, costs the creator nothing: no edit, no line of
//! output, no stopped build.
//!
//! The type check and the bundler read an effective configuration
//! ([`effective`]): every setting of the chain in one file with no `extends`,
//! without what TypeScript 7 rejects or reads another way than the compiler
//! the scene was written for. It is written to `.dcl-cache/tsconfig.json`
//! when the chain needs it, and the scene's own file is read when it says
//! the same. So a file that cannot be written does not stop a build either,
//! and a run with `--no-tsconfig-edit` ([`prepare_with`]) builds the same
//! scene without ever writing the file.
//!
//! The edits, their order, the bytes they leave and the options of the
//! effective configuration are those of `@dcl/sdk-commands` (`prepareTsconfig`
//! in its `src/logic/tsconfig.ts`): the two tools run the cases of
//! `library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7` and give the
//! same for each. The settings are read from the tsconfig chain before the
//! compiler runs, as that tool reads them: the compiler's report does not say
//! which `"*"` target stands in for `baseUrl`, nor what a `paths` target was
//! relative to.
//!
//! What is read is the creator's, and may be anything: each file is read in
//! one pass over its text, and a file over [`FILE_BYTES`], or one that is no
//! plain file, is not read. The sources of the scene are never read.

use std::path::{Path, PathBuf};

use dcl_scene_authoring::jsjson::{self, JsValue};

use crate::check_stamp::CACHE_DIR;
use crate::paths::{absolute, lexical, posix};

/// One edit of the scene's tsconfig.json: the text that was there and the
/// text that is there now. A removed setting has an empty `to`, an added one
/// an empty `from`. `file` is relative to the scene's folder.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Edit {
    pub file: String,
    pub from: String,
    pub to: String,
    /// The setting that was removed or given a value, for the summary.
    #[serde(skip)]
    pub name: Option<&'static str>,
    /// The object an added member went into, when it is not
    /// `compilerOptions`.
    #[serde(skip)]
    pub into: Option<&'static str>,
}

/// The corrected text of a tsconfig.json, the text it was read with, and
/// the edits that lead from the one to the other.
pub struct Correction {
    pub original: String,
    pub corrected: String,
    pub edits: Vec<Edit>,
}

const FILE: &str = "tsconfig.json";

/// The name of the effective configuration in the scene's cache folder
/// ([`effective_file`]).
const EFFECTIVE_NAME: &str = "tsconfig.json";

/// The file of the effective configuration of the scene in `root`: beside
/// the stamp of the type check, in a folder the watcher does not watch.
pub fn effective_file(root: &Path) -> PathBuf {
    root.join(CACHE_DIR).join(EFFECTIVE_NAME)
}

/// TypeScript 7 removed these.
const REMOVED_OPTIONS: [&str; 2] = ["baseUrl", "downlevelIteration"];

/// TypeScript 7 does not know these: it rejects each file that gives one a
/// value, whatever the files that extend it say.
const UNKNOWN_OPTIONS: [&str; 1] = ["suppressExcessPropertyErrors"];

/// With these false, `bundler` finds a file of a package by its path, as
/// `node` did, whatever the package's `exports` say.
const AS_NODE: [&str; 2] = ["resolvePackageJsonExports", "resolvePackageJsonImports"];

/// The compiler options that name a file or a folder, from the folder of the
/// file that sets them.
const PATH_OPTIONS: [&str; 7] = [
    "rootDir",
    "outDir",
    "declarationDir",
    "tsBuildInfoFile",
    "outFile",
    "rootDirs",
    "typeRoots",
];

/// The options that give the compiler an output folder: without `rootDir`,
/// its layout starts at the folder of the tsconfig.
const OUTPUT_OPTIONS: [&str; 3] = ["outDir", "declarationDir", "composite"];

/// A `moduleResolution` that TypeScript 7 removed.
fn node_resolution(value: &str) -> bool {
    ["node", "node10", "classic"]
        .iter()
        .any(|old| value.eq_ignore_ascii_case(old))
}

/// A `module` that every compiler that has `bundler` accepts with it.
fn es_module(value: &str) -> bool {
    ["es6", "es2015", "es2020", "es2022", "esnext", "preserve"]
        .iter()
        .any(|es| value.eq_ignore_ascii_case(es))
}

/// What JavaScript's `\s` takes: the edits keep to the text that
/// sdk-commands reads with it.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// Where the string that opens at `at` closes, when one does.
fn string_end(text: &str, at: usize) -> Option<usize> {
    let mut chars = text[at..].char_indices();
    chars.next().filter(|(_, c)| *c == '"')?;
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => return Some(at + i + 1),
            '\\' => drop(chars.next().filter(|(_, c)| !line_end(*c))?),
            _ => {}
        }
    }
    None
}

fn char_at(text: &str, at: usize) -> char {
    text[at..].chars().next().unwrap_or_default()
}

/// A string, a comment, a punctuation mark or a bare word of a tsconfig
/// file, with its offset; white space is between them.
struct Token<'a> {
    at: usize,
    text: &'a str,
    comment: bool,
}

/// The tokens of a tsconfig file, in one pass over its text: every character
/// is read once, so a file costs its length whatever it holds. None when the
/// text is not JSON with comments: a string or a block comment that does not
/// end, an escape before the end of a line, or a `/` that starts no comment.
fn tokens(text: &str) -> Option<Vec<Token<'_>>> {
    #[cfg(test)]
    READINGS.with(|readings| readings.set(readings.get() + 1));
    let word = |c: char| !js_space(c) && !"{}[]:,\"/".contains(c);
    let mut out = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let c = char_at(text, at);
        let (end, comment) = if js_space(c) {
            at += c.len_utf8();
            continue;
        } else if c == '"' {
            (string_end(text, at)?, false)
        } else if rest.starts_with("//") {
            (at + rest.find(line_end).unwrap_or(rest.len()), true)
        } else if let Some(body) = rest.strip_prefix("/*") {
            (at + 2 + body.find("*/")? + 2, true)
        } else if c == '/' {
            return None;
        } else if "{}[]:,".contains(c) {
            (at + 1, false)
        } else {
            (at + rest.find(|c| !word(c)).unwrap_or(rest.len()), false)
        };
        out.push(Token {
            at,
            text: &text[at..end],
            comment,
        });
        at = end;
    }
    Some(out)
}

#[cfg(test)]
thread_local! {
    /// How many times this thread read the text of a file into tokens: what
    /// a test counts to show that a file is read a fixed number of times,
    /// whatever it holds.
    static READINGS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The most objects and lists one inside the other that a tsconfig file, or
/// the package.json of a package it extends, is read with: no reader goes
/// deeper, whatever the file holds.
pub(crate) const NESTED: usize = 64;

/// A token as strict JSON has it: the compiler takes a control character
/// inside a string, such as a tab, and a strict parser does not, so it is
/// written as its escape. A line end is not one: no reader takes a string
/// with it. A character after a backslash stays as it is.
fn strict_token(token: &str) -> std::borrow::Cow<'_, str> {
    let control = |c: char| c < ' ' && c != '\n' && c != '\r';
    if !token.contains(control) {
        return token.into();
    }
    let mut out = String::with_capacity(token.len() + 8);
    let mut chars = token.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => out.extend([Some(c), chars.next()].into_iter().flatten()),
            c if control(c) => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.into()
}

/// The text as strict JSON: no byte order mark, no comment, no comma before
/// a closing brace or bracket, a plain space for each white space character
/// between the tokens (the compiler takes more of them than a strict parser
/// does), and each token as [`strict_token`] has it; and whether the text is
/// plain: one that a strict reader of JSON with comments takes too, with no
/// such white space, no such token, no name given twice in one object (such
/// a reader refuses a second member of a name it knows) and no `//` comment
/// that a carriage return ends without a line feed (it reads on to the next
/// line feed). None when the text is not JSON with comments ([`tokens`]), or
/// is nested deeper than [`NESTED`].
fn strict(text: &str) -> Option<(String, bool)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let all = tokens(text)?;
    let mut depth = 0_usize;
    for token in &all {
        match token.text {
            "{" | "[" => depth += 1,
            "}" | "]" => depth = depth.saturating_sub(1),
            _ => {}
        }
        if depth > NESTED {
            return None;
        }
    }
    // For each token, the next one that is not a comment.
    let mut following = vec![None; all.len()];
    let mut after = None;
    for (index, token) in all.iter().enumerate().rev() {
        following[index] = after;
        if !token.comment {
            after = Some(token.text);
        }
    }
    let mut out = String::with_capacity(text.len());
    let json_space = |between: &str| between.bytes().all(|b| b" \t\n\r".contains(&b));
    let mut plain = true;
    let mut end = 0;
    // The names of each object that is open, and none for a list.
    let mut names: Vec<Option<std::collections::HashSet<String>>> = Vec::new();
    for (token, following) in all.iter().zip(following) {
        plain &= json_space(&text[end..token.at]);
        out.extend(text[end..token.at].chars().map(|_| ' '));
        end = token.at + token.text.len();
        let trailing = token.text == "," && matches!(following, Some("}" | "]"));
        // A comment is white space, as the compiler reads it: the words on
        // its two sides stay two words.
        match token.comment {
            true => {
                out.push(' ');
                let rest = &text[end..];
                let lone = rest.starts_with('\r') && !rest.starts_with("\r\n");
                plain &= !(token.text.starts_with("//") && lone);
            }
            false if !trailing => {
                let strict = strict_token(token.text);
                plain &= matches!(strict, std::borrow::Cow::Borrowed(_));
                match (token.text, following) {
                    ("{", _) => names.push(Some(Default::default())),
                    ("[", _) => names.push(None),
                    ("}" | "]", _) => drop(names.pop()),
                    (_, Some(":")) => {
                        let name = serde_json::from_str::<String>(&strict).ok();
                        if let (Some(Some(seen)), Some(name)) = (names.last_mut(), name) {
                            plain &= seen.insert(name);
                        }
                    }
                    _ => {}
                }
                out.push_str(&strict);
            }
            false => {}
        }
    }
    Some((out, plain && json_space(&text[end..])))
}

/// A tsconfig file's document. The file may have comments, trailing commas
/// and a byte order mark; a repeated key keeps its last value.
pub fn parse(text: &str) -> Option<JsValue> {
    jsjson::parse(&strict(text)?.0).ok()
}

/// Where a value of the file starts and ends, so that an edit keeps the rest
/// of the text.
struct Node {
    start: usize,
    end: usize,
    kind: Kind,
}

enum Kind {
    /// The text of a string; None for a number, a boolean or null.
    Scalar(Option<String>),
    Object(Vec<Member>),
    Array(Vec<Node>),
}

struct Member {
    key: String,
    start: usize,
    value: Node,
    /// Where the comma after the value is, when there is one.
    comma: Option<usize>,
}

fn syntax_tree(text: &str) -> Option<Node> {
    /// The comma after an entry, or none before the closing token.
    fn comma(tokens: &[(usize, &str)], next: &mut usize, close: &str) -> Option<Option<usize>> {
        let (at, token) = *tokens.get(*next)?;
        match token {
            "," => {
                *next += 1;
                Some(Some(at))
            }
            token if token == close => Some(None),
            _ => None,
        }
    }
    fn value(tokens: &[(usize, &str)], next: &mut usize, depth: usize) -> Option<Node> {
        let (start, open) = *tokens.get(*next)?;
        *next += 1;
        let close = match open {
            "{" => "}",
            "[" => "]",
            scalar => {
                let parsed: serde_json::Value = serde_json::from_str(&strict_token(scalar)).ok()?;
                let text = parsed.as_str().map(str::to_string);
                let end = start + scalar.len();
                let kind = Kind::Scalar(text);
                return Some(Node { start, end, kind });
            }
        };
        if depth == NESTED {
            return None;
        }
        let (mut members, mut items) = (Vec::new(), Vec::new());
        loop {
            let (at, token) = *tokens.get(*next)?;
            if token == close {
                *next += 1;
                let kind = match open {
                    "{" => Kind::Object(members),
                    _ => Kind::Array(items),
                };
                let end = at + 1;
                return Some(Node { start, end, kind });
            }
            if open == "[" {
                items.push(value(tokens, next, depth + 1)?);
                comma(tokens, next, close)?;
                continue;
            }
            *next += 1;
            let key: String = serde_json::from_str(&strict_token(token)).ok()?;
            (tokens.get(*next)?.1 == ":").then_some(())?;
            *next += 1;
            let value = value(tokens, next, depth + 1)?;
            let comma = comma(tokens, next, close)?;
            members.push(Member {
                key,
                start: at,
                value,
                comma,
            });
        }
    }
    let tokens: Vec<(usize, &str)> = tokens(text)?
        .into_iter()
        .filter(|token| !token.comment)
        .map(|token| (token.at, token.text))
        .collect();
    value(&tokens, &mut 0, 0)
}

fn members(node: &Node) -> Option<&[Member]> {
    match &node.kind {
        Kind::Object(members) => Some(members),
        _ => None,
    }
}

/// As in the document, the last of two settings with one name applies.
fn member<'a>(node: &'a Node, key: &str) -> Option<(usize, &'a Member)> {
    let mut all = members(node)?.iter().enumerate();
    all.rfind(|(_, each)| each.key == key)
}

fn splice(text: &str, start: usize, end: usize, by: &str) -> String {
    format!("{}{by}{}", &text[..start], &text[end..])
}

/// A member as the file has it, from its name to the end of its value.
fn member_text<'a>(text: &'a str, each: &Member) -> &'a str {
    &text[each.start..each.value.end]
}

/// White space, then at most a `//` comment that ends the line.
fn blank_or_line_comment(rest: &str) -> bool {
    let rest = rest.trim_start_matches(js_space);
    match rest.strip_prefix("//") {
        Some(comment) => comment
            .find(line_end)
            .is_none_or(|end| comment[end..].chars().all(js_space)),
        None => rest.is_empty(),
    }
}

/// What goes from `text` with the members of an object at the indexes
/// `named`, as ranges in the order of the file: each member with its comma,
/// and its line, with the comment at its end, when nothing else is on it; the
/// comma before a member that was the last one goes too. The members are
/// taken the last one first, and each range is found in the text that the
/// ranges after it leave, so no text is written for a member: a file costs
/// its length whatever the number of members.
fn deleted_ranges(text: &str, all: &[Member], named: &[usize]) -> Vec<(usize, usize)> {
    /// Where the text goes on from `at`, and how many of the ranges are
    /// after that place, of the `left` nearest.
    fn kept(gone: &[(usize, usize)], mut at: usize, mut left: usize) -> (usize, usize) {
        while left > 0 && gone[left - 1].0 == at {
            left -= 1;
            at = gone[left].1;
        }
        (at, left)
    }
    let mut commas: Vec<Option<usize>> = all.iter().map(|each| each.comma).collect();
    // The ranges, the last one of the file first: no two of them meet.
    let mut gone: Vec<(usize, usize)> = Vec::new();
    for &index in named.iter().rev() {
        let member = &all[index];
        let comma = commas[index];
        let after = comma.map_or(member.value.end, |comma| comma + 1);
        let after = kept(&gone, after, gone.len());
        let (mut to, mut left) = after;
        // The member starts its line, and the rest of the line, as it is
        // left, is white space or a `//` comment.
        let before = text[..member.start].trim_end_matches(|c| c != '\n' && js_space(c));
        let mut alone = before.is_empty() || before.ends_with('\n');
        if alone {
            let mut rest = String::new();
            while to < text.len() && !rest.ends_with('\n') {
                let c = char_at(text, to);
                rest.push(c);
                (to, left) = kept(&gone, to + c.len_utf8(), left);
            }
            alone = blank_or_line_comment(&rest);
        }
        let from = match alone {
            true => before.len(),
            false => {
                (to, left) = after;
                while matches!(text.as_bytes().get(to), Some(b' ' | b'\t')) {
                    (to, left) = kept(&gone, to + 1, left);
                }
                member.start
            }
        };
        // The ranges it reached are a part of it.
        gone.truncate(left);
        gone.push((from, to));
        // The comma after it goes with it; when it is the last member, the
        // comma before it.
        let previous = index.checked_sub(1).and_then(|before| commas[before]);
        if let (None, Some(previous)) = (comma, previous) {
            gone.push((previous, previous + 1));
            commas[index - 1] = None;
        }
    }
    gone.reverse();
    gone
}

/// Whether `line`, the rest of a line, is comments and nothing else: block
/// comments that end on the line, then at most one `//` comment. Each block
/// comment is read to its own end, and what follows it is read as the line
/// was: a brace after a comment is not a part of one.
fn only_comments(line: &str) -> bool {
    let mut at = 0;
    loop {
        let rest = line[at..].trim_start_matches([' ', '\t']);
        // The line ends here, or a `//` comment starts after white space.
        if at == line.len() || rest.starts_with("//") {
            return true;
        }
        let Some(body) = rest.strip_prefix("/*") else {
            return false;
        };
        let Some(end) = body.find("*/") else {
            return false;
        };
        at = line.len() - body.len() + end + 2;
    }
}

/// The line break and indentation that `before`, the text in front of a
/// member, ends with.
fn line_break(before: &str) -> Option<&str> {
    let line = before.trim_end_matches([' ', '\t']).strip_suffix('\n')?;
    let start = line.strip_suffix('\r').map_or(line.len(), str::len);
    Some(&before[start..])
}

/// Adds a member after the last one of an object: on a line of its own, with
/// the same indentation, when the last one starts a line, and after a space
/// when it does not. A comment at the end of the last member's line stays
/// with that member.
fn add_member(text: &str, object: &Node, added: &str) -> Option<String> {
    let members = members(object)?;
    let Some(last) = members.last() else {
        let (start, end) = (object.start + 1, object.end - 1);
        return Some(match text[start..end].chars().all(js_space) {
            true => splice(text, start, end, &format!(" {added} ")),
            false => splice(text, start, start, &format!(" {added}")),
        });
    };
    let before = match members.len() {
        1 => &text[object.start + 1..last.start],
        n => &text[members[n - 2].comma? + 1..last.start],
    };
    let separator = line_break(before);
    let mut at = last.comma.map_or(last.value.end, |comma| comma + 1);
    if separator.is_some() {
        let rest = &text[at..];
        let line = &rest[..rest.find(['\r', '\n']).unwrap_or(rest.len())];
        let after = &rest[line.len()..];
        let ends = after.is_empty() || after.starts_with('\n') || after.starts_with("\r\n");
        if ends && only_comments(line) {
            at += line.len();
        }
    }
    let separator = separator.unwrap_or(" ");
    Some(match last.comma {
        Some(_) => splice(text, at, at, &format!("{separator}{added},")),
        None => {
            let with = splice(text, at, at, &format!("{separator}{added}"));
            splice(&with, last.value.end, last.value.end, ",")
        }
    })
}

/// One step of the correction; a member is a member of `compilerOptions`.
enum Step {
    /// Deletes every member of that name, the last one first.
    Remove(&'static str),
    /// Writes another member in the place of the last one of that name, and
    /// deletes the ones before it, the last one first.
    Replace(&'static str, String),
    /// Writes the value of a member, and the member when the file does not
    /// have it.
    Set(&'static str, String),
    /// Writes a target of `paths`: the entry, and the item of its list.
    Target(usize, Option<usize>, String),
    /// Adds an entry to `paths`.
    Path(String),
}

/// What one member had and has now, for an [`Edit`].
struct Change {
    from: String,
    to: String,
    name: Option<&'static str>,
    into: Option<&'static str>,
}

fn quoted(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| format!("{text:?}"))
}

fn missing(name: &str) -> String {
    format!("compilerOptions has no {name}")
}

fn no_place(name: &str) -> String {
    format!("{name} is not an object a member can be added to")
}

/// The text after the `paths` target steps among `steps`, which are in the
/// order of the file, and what each replaced with what; or why one does not
/// apply. The file is read once for all of them and the text written once:
/// a file may have as many targets as it has bytes.
fn apply_targets(text: &str, steps: &[Step]) -> Result<(String, Vec<(String, String)>), String> {
    let no_target = || "paths has no such target".to_string();
    let root = syntax_tree(text).ok_or("the file is not JSON with comments")?;
    let (_, holder) = member(&root, "compilerOptions").ok_or("the file has no compilerOptions")?;
    let (_, paths) = member(&holder.value, "paths").ok_or_else(|| missing("paths"))?;
    let entries = members(&paths.value).ok_or_else(|| no_place("paths"))?;
    let mut out = String::with_capacity(text.len());
    let mut changes = Vec::new();
    let mut end = 0;
    for step in steps {
        let Step::Target(entry, item, value) = step else {
            continue;
        };
        let entry = &entries.get(*entry).ok_or_else(no_target)?.value;
        let target = match (item, &entry.kind) {
            (Some(item), Kind::Array(items)) => items.get(*item).ok_or_else(no_target)?,
            (None, _) => entry,
            _ => return Err(no_target()),
        };
        if target.start < end {
            return Err("the paths targets are not in the order of the file".to_string());
        }
        out.push_str(&text[end..target.start]);
        out.push_str(value);
        changes.push((text[target.start..target.end].to_string(), value.clone()));
        end = target.end;
    }
    out.push_str(&text[end..]);
    Ok((out, changes))
}

/// The text after a step that deletes the members of `compilerOptions`
/// named `name`, with the text each member had, the last one first; with
/// `by`, that text is written in the place of the last one. The file is read
/// once and its text written once, whatever the number of members
/// ([`deleted_ranges`]).
fn apply_to_each(
    text: &str,
    name: &str,
    by: Option<&str>,
) -> Result<(String, Vec<String>), String> {
    let root = syntax_tree(text).ok_or("the file is not JSON with comments")?;
    let (_, holder) = member(&root, "compilerOptions").ok_or("the file has no compilerOptions")?;
    let all = members(&holder.value).ok_or("compilerOptions is not an object")?;
    let named = all.iter().enumerate().filter(|(_, each)| each.key == name);
    let mut named: Vec<usize> = named.map(|(index, _)| index).collect();
    let last = match by {
        Some(by) => Some((&all[named.pop().ok_or_else(|| missing(name))?], by)),
        None if named.is_empty() => return Err(missing(name)),
        None => None,
    };
    let gone = named.iter().rev().map(|index| &all[*index]);
    let was = last.iter().map(|(last, _)| *last).chain(gone);
    let was = was
        .map(|each| member_text(text, each).to_string())
        .collect();
    let mut out = String::with_capacity(text.len());
    let mut write = |piece: &str| {
        #[cfg(test)]
        WRITTEN.with(|written| written.set(written.get() + piece.len()));
        out.push_str(piece);
    };
    let mut at = 0;
    for (from, to) in deleted_ranges(text, all, &named) {
        write(&text[at..from]);
        at = to;
    }
    // The member that is written in the place of the last one is after
    // everything that goes.
    if let Some((last, by)) = last {
        write(&text[at..last.start]);
        write(by);
        at = last.value.end;
    }
    write(&text[at..]);
    Ok((out, was))
}

#[cfg(test)]
thread_local! {
    /// How many bytes this thread wrote for the steps that delete members:
    /// what a test counts to show that the text of a file is written once
    /// for a step, whatever the number of members.
    static WRITTEN: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The text after one step, with one change for each member it wrote or
/// deleted; or why the step does not apply to the text.
fn apply(text: &str, step: &Step) -> Result<(String, Vec<Change>), String> {
    let change = |from: &str, to: &str, name, into| Change {
        from: from.to_string(),
        to: to.to_string(),
        name,
        into,
    };
    let (name, by) = match step {
        Step::Remove(name) => (*name, None),
        Step::Replace(name, by) => (*name, Some(by.as_str())),
        Step::Target(..) => {
            let (text, changes) = apply_targets(text, std::slice::from_ref(step))?;
            let changes = changes.iter();
            let changes = changes.map(|(from, to)| change(from, to, None, None));
            return Ok((text, changes.collect()));
        }
        Step::Set(..) | Step::Path(_) => {
            let (text, one) = apply_one(text, step)?;
            return Ok((text, vec![one]));
        }
    };
    let (text, was) = apply_to_each(text, name, by)?;
    // Only the first of them, the last member of the file, is written.
    let written = by.into_iter().chain(std::iter::repeat(""));
    let changes = was.iter().zip(written);
    let changes = changes.map(|(from, to)| change(from, to, Some(name), None));
    Ok((text, changes.collect()))
}

/// [`apply`] for a step that writes one member of `compilerOptions` or of
/// its `paths`.
fn apply_one(text: &str, step: &Step) -> Result<(String, Change), String> {
    let change = |from: &str, to: &str, name| Change {
        from: from.to_string(),
        to: to.to_string(),
        name,
        into: None,
    };
    let root = syntax_tree(text).ok_or("the file is not JSON with comments")?;
    let (_, holder) = member(&root, "compilerOptions").ok_or("the file has no compilerOptions")?;
    let options = &holder.value;
    members(options).ok_or("compilerOptions is not an object")?;
    match step {
        Step::Set(name, value) => Ok(match member(options, name) {
            Some((_, found)) => {
                let to = format!("{}{value}", &text[found.start..found.value.start]);
                let from = member_text(text, found);
                let text = splice(text, found.value.start, found.value.end, value);
                (text, change(from, &to, Some(*name)))
            }
            None => {
                let to = format!("{}: {value}", quoted(name));
                let added = add_member(text, options, &to);
                let text = added.ok_or_else(|| no_place("compilerOptions"))?;
                (text, change("", &to, None))
            }
        }),
        Step::Path(entry) => {
            let (_, paths) = member(options, "paths").ok_or_else(|| missing("paths"))?;
            let added = add_member(text, &paths.value, entry);
            let text = added.ok_or_else(|| no_place("paths"))?;
            let into = Some("paths");
            Ok((
                text,
                Change {
                    into,
                    ..change("", entry, None)
                },
            ))
        }
        _ => Err("the step writes more than one member".to_string()),
    }
}

/// One file of a tsconfig chain: its document and its `compilerOptions`.
pub struct Config {
    pub file: PathBuf,
    pub doc: JsValue,
    options: Vec<(String, JsValue)>,
}

impl Config {
    /// The file `file` with the document `doc`.
    pub fn new(file: PathBuf, doc: JsValue) -> Self {
        let options = match doc.get("compilerOptions") {
            Some(JsValue::Object(options)) => options.clone(),
            _ => Vec::new(),
        };
        Config { file, doc, options }
    }
}

/// The files of a tsconfig chain, each after the files it extends: a setting
/// is the last file's that has it. Every reader of a scene's chain reads this
/// one: the correction, the effective configuration, the stamp of the type
/// check and the steps of a failed one.
pub struct Chain {
    pub files: Vec<Config>,
    /// Whether every file is one that a strict reader of JSON with comments
    /// takes ([`strict`]): the bundler is such a reader, and gets the
    /// effective configuration of a chain with a file it does not take.
    pub plain: bool,
    /// False when a file of the chain is not read ([`read_file`]) or not
    /// found, when an `extends` is not a string or a list of strings, when a
    /// file extends itself through others, or when the chain has more than
    /// [`CHAIN_FILES`] files or `extends` values: the type checker is the one
    /// that reports it.
    pub complete: bool,
}

/// The most bytes of a file of a chain, and of the package.json of a package
/// it extends: a larger one is not read.
pub const FILE_BYTES: usize = 1 << 20;

/// The bytes of `file`, when it is a plain file, or a link to one, that can
/// be read and has at most [`FILE_BYTES`]. Nothing else is opened: a pipe
/// would keep the reader until somebody writes to it. At most one byte more
/// is read, whatever the file is.
pub(crate) fn read_capped(file: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    let most = u64::try_from(FILE_BYTES).unwrap_or(u64::MAX);
    std::fs::metadata(file).ok().filter(|meta| meta.is_file())?;
    let opened = std::fs::File::open(file).ok()?;
    opened.metadata().ok().filter(|meta| meta.is_file())?;
    opened
        .take(most.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= FILE_BYTES).then_some(bytes)
}

/// Whether a document has the shape of a tsconfig file: an object, whose
/// `compilerOptions`, and the `paths` in it, are each an object, null or
/// absent.
fn shaped(doc: &JsValue) -> bool {
    let object =
        |value: Option<&JsValue>| matches!(value, None | Some(JsValue::Null | JsValue::Object(_)));
    let options = doc.get("compilerOptions");
    let paths = options.and_then(|options| options.get("paths"));
    matches!(doc, JsValue::Object(_)) && object(options) && object(paths)
}

/// The document of a file of a chain, and whether its text is plain
/// ([`strict`]); `text` stands for its content when it is not the one on
/// disk. None for a file that is not read: one that is missing, is over
/// [`FILE_BYTES`], is not JSON with comments, or has a value of the wrong
/// shape ([`shaped`]).
fn read_file(file: &Path, text: Option<&str>) -> Option<(JsValue, bool)> {
    let on_disk;
    let text = match text {
        Some(text) => text,
        None => {
            on_disk = String::from_utf8(read_capped(file)?).ok()?;
            &on_disk
        }
    };
    if text.len() > FILE_BYTES {
        return None;
    }
    let (strict, plain) = strict(text)?;
    let doc = jsjson::parse(&strict).ok().filter(shaped)?;
    Some((doc, plain))
}

/// The most files a chain is read to, and the most `extends` values that are
/// looked up for it. The compiler has no limit: a chain past this one is left
/// to it.
pub const CHAIN_FILES: usize = 128;

/// The chain of the scene's tsconfig.json. `text` stands for the content of
/// that file when it is not the one on disk.
///
/// The compiler gives each file the settings of the files it extends, a
/// later one of a list over an earlier one, then its own. So a file that two
/// files extend counts where it is met last, and it is read once: the files
/// are walked from the nearest, the later of a list first, and a file met
/// again adds nothing after its first place.
fn read_config(tsconfig: &Path, text: Option<&str>) -> Chain {
    struct Reader {
        /// The nearest file first.
        files: Vec<Config>,
        /// Each file met, and whether the files it extends are still read.
        open: std::collections::HashMap<PathBuf, bool>,
        complete: bool,
        plain: bool,
        resolver: crate::tsconfig_extends::Resolver,
        /// Each value that is looked up, whether it names a file or not,
        /// and a file that was read before or not.
        values: usize,
    }
    fn read(file: &Path, text: Option<&str>, reader: &mut Reader) {
        if reader.open.len() == CHAIN_FILES {
            reader.complete = false;
            return;
        }
        let Some((doc, plain)) = read_file(file, text) else {
            reader.complete = false;
            return;
        };
        reader.plain &= plain;
        // A value that is not a string names no file: the chain is not
        // complete, and the file keeps its own settings.
        let bases: &[JsValue] = match doc.get("extends") {
            Some(JsValue::Array(bases)) => bases,
            Some(base) => std::slice::from_ref(base),
            None => &[],
        };
        let bases: Vec<Option<String>> = bases
            .iter()
            .map(|base| base.as_str().map(str::to_string))
            .collect();
        reader.open.insert(file.to_path_buf(), true);
        reader.files.push(Config::new(file.to_path_buf(), doc));
        for base in bases.iter().rev() {
            if reader.values == CHAIN_FILES {
                reader.complete = false;
                break;
            }
            reader.values += 1;
            let base = base.as_deref();
            let base = base.and_then(|base| reader.resolver.extended(file, base));
            match base
                .as_ref()
                .map(|base| (base, reader.open.get(base).copied()))
            {
                Some((base, None)) => read(base, None, reader),
                Some((_, Some(false))) => {}
                Some((_, Some(true))) | None => reader.complete = false,
            }
        }
        reader.open.insert(file.to_path_buf(), false);
    }
    let mut reader = Reader {
        files: Vec::new(),
        open: std::collections::HashMap::new(),
        complete: true,
        plain: true,
        resolver: crate::tsconfig_extends::Resolver::default(),
        values: 0,
    };
    read(tsconfig, text, &mut reader);
    reader.files.reverse();
    Chain {
        files: reader.files,
        complete: reader.complete,
        plain: reader.plain,
    }
}

/// The chain of the scene in `root`, from its tsconfig.json as it is on disk.
pub fn chain(root: &Path) -> Chain {
    read_config(&root.join(FILE), None)
}

/// The value of a compiler option and the file that sets it: a file
/// overrides the files it extends. A null is a value here: it clears the
/// setting. The name is the option's as the compiler writes it: it takes no
/// other case.
pub fn setting<'a>(files: &'a [Config], name: &str) -> Option<(&'a Path, &'a JsValue)> {
    files.iter().rev().find_map(|config| {
        let (_, value) = config.options.iter().rfind(|(key, _)| key == name)?;
        Some((config.file.as_path(), value))
    })
}

/// Whether the effective configuration leaves the setting out or rewrites
/// it, so that the compiler does not come to it: an option TypeScript 7
/// removed or does not know, and a `moduleResolution` it removed. `value` is
/// the one the compiler names, when it names one.
pub fn neutral_setting(option: &str, value: Option<&str>) -> bool {
    REMOVED_OPTIONS.contains(&option)
        || UNKNOWN_OPTIONS.contains(&option)
        || (option == "moduleResolution" && value.is_some_and(node_resolution))
}

/// As JavaScript takes a value in a condition.
pub(crate) fn truthy(value: &JsValue) -> bool {
    match value {
        JsValue::Null => false,
        JsValue::Bool(on) => *on,
        JsValue::Number(n) => *n != 0.0 && !n.is_nan(),
        JsValue::String(text) => !text.is_empty(),
        JsValue::Array(_) | JsValue::Object(_) => true,
    }
}

fn folder(file: &Path) -> PathBuf {
    file.parent().map(Path::to_path_buf).unwrap_or_default()
}

/// `paths` when it has a value, with the file that sets it and its entries.
fn paths_of(files: &[Config]) -> Option<(&Path, &[(String, JsValue)])> {
    let (file, value) = setting(files, "paths").filter(|(_, value)| truthy(value))?;
    Some(match value {
        JsValue::Object(entries) => (file, entries.as_slice()),
        _ => (file, &[][..]),
    })
}

/// At the start of a path of any file of the chain, it stands for the folder
/// of the scene's tsconfig.json.
const CONFIG_DIR: &str = "${configDir}";

/// Where a path of a tsconfig file points, as the compiler reads it: from
/// the folder of `file`, the file that has it, or from `root`, the folder of
/// the scene's tsconfig.json, when it starts with `${configDir}`. A path that
/// starts at a root ([`absolute`]) is not below that folder, with either
/// slash: the compiler reads `\` as `/`.
fn located(root: &Path, file: &Path, path: &str) -> PathBuf {
    lexical(&match path.strip_prefix(CONFIG_DIR) {
        Some(below) => root.join(below.trim_start_matches(['/', '\\'])),
        None if absolute(path) => folder(file).join(path.replace('\\', "/")),
        None => folder(file).join(path),
    })
}

/// `baseUrl` as a folder, when it is set. The scene's tsconfig.json is the
/// last file of the chain.
fn base_url(files: &[Config]) -> Option<PathBuf> {
    let (file, value) = setting(files, "baseUrl")?;
    let root = folder(&files.last()?.file);
    Some(located(&root, file, value.as_str()?))
}

/// A path that starts with `./` or `../`, or is `.` or `..`.
fn relative(path: &str) -> bool {
    ["..", "."].iter().any(|dots| {
        let rest = path.strip_prefix(dots);
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with(['/', '\\']))
    })
}

/// A `paths` target for `file`, written from `from`, the folder of the
/// tsconfig that has it.
fn relative_target(from: &Path, file: &Path) -> String {
    let (from, to): (Vec<_>, Vec<_>) = (from.components().collect(), file.components().collect());
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let below = to[shared..]
        .iter()
        .map(|part| part.as_os_str().to_string_lossy().into_owned());
    let parts: Vec<String> = std::iter::repeat_n("..".to_string(), from.len() - shared)
        .chain(below)
        .collect();
    let relative = parts.join("/");
    match relative == ".." || relative.starts_with("../") {
        true => relative,
        false => format!("./{relative}"),
    }
}

/// A path that starts at a root: `/`, `\\` or a drive.
fn rooted(path: &str) -> bool {
    path.starts_with(['/', '\\']) || Path::new(path).is_absolute()
}

/// `baseUrl` as its file has it, when it starts at a root
/// ([`rooted_target`]).
fn rooted_base_url(files: &[Config]) -> Option<&str> {
    let (_, value) = setting(files, "baseUrl")?;
    value.as_str().filter(|value| rooted(value))
}

/// A `paths` target for `target` below `base`, a `baseUrl` that starts at a
/// root: written from that root, as the file has it, with `/`. A climb from
/// the folder of the file to it would name another place in another folder,
/// and none from another drive.
fn rooted_target(base: &str, target: &str) -> String {
    let whole = format!("{base}/{target}").replace('\\', "/");
    let name = whole.find('/').unwrap_or(whole.len());
    let slashes = whole[name..].len() - whole[name..].trim_start_matches('/').len();
    let (root, below) = whole.split_at(name + slashes);
    let mut parts: Vec<&str> = Vec::new();
    for part in below.split('/') {
        match part {
            ".." => drop(parts.pop()),
            "" | "." => {}
            part => parts.push(part),
        }
    }
    format!("{root}{}", parts.join("/"))
}

/// The targets of one `paths` entry: a list, or one value.
fn targets(at: &JsValue) -> &[JsValue] {
    match at {
        JsValue::Array(all) => all,
        one => std::slice::from_ref(one),
    }
}

/// Each `paths` target that TypeScript 7 does not accept, with the target to
/// write in its place, in the file that has `paths`. A target was relative to
/// `baseUrl`; without it, to the folder of that file. One that starts with
/// `${configDir}` names its folder by itself, as an absolute one does. A
/// target is written from the folder of that file, and from the root when
/// `baseUrl` starts at one.
fn paths_replacements(files: &[Config]) -> Vec<(String, String)> {
    let Some((file, entries)) = paths_of(files) else {
        return Vec::new();
    };
    let directory = folder(file);
    let base = base_url(files).unwrap_or_else(|| directory.clone());
    let far = rooted_base_url(files);
    let all = entries.iter().flat_map(|(_, at)| targets(at));
    all.filter_map(JsValue::as_str)
        .filter(|target| !absolute(target) && !target.starts_with(CONFIG_DIR))
        .filter(|target| !(base == directory && relative(target)))
        .map(|target| {
            let to = match far {
                Some(far) => rooted_target(far, target),
                None => relative_target(&directory, &lexical(&base.join(target))),
            };
            (target.to_string(), to)
        })
        .collect()
}

/// A `paths` entry, and a `paths` value, as JSON on one line.
fn paths_entry((key, targets): &(String, Vec<String>)) -> String {
    let targets: Vec<String> = targets.iter().map(|target| quoted(target)).collect();
    format!("{}: [{}]", quoted(key), targets.join(", "))
}

fn paths_object(entries: &[(String, Vec<String>)]) -> String {
    let entries: Vec<String> = entries.iter().map(paths_entry).collect();
    format!("{{ {} }}", entries.join(", "))
}

/// The steps that make the settings of a scene's own tsconfig.json ones that
/// TypeScript 7 accepts, in the order they are made. Only what that file sets
/// is deleted or rewritten, because the creator's editor reads it. What a
/// file it extends sets is never answered with a line in the scene's file:
/// the type check gets a configuration without it ([`effective`]).
/// - `baseUrl` and the `paths` targets that need it are corrected when both
///   are the scene's own; when a file the scene extends has one of the two,
///   the file keeps them, since no edit would mean the same to every
///   compiler. So do they when the chain is not complete, as before the
///   package of an extended file is installed: the file that is not read may
///   have one of the two.
/// - A `baseUrl` that goes always leaves `"*"` in `paths`, with the folder
///   it named: the names it resolved resolve as before, whatever the scene's
///   sources import. An entry `"*"` of the scene's own is kept as it is. A
///   `paths` that the file sets to null gets the object with that entry in
///   the place of null. The entry is written from the folder of the file,
///   and from the root when `baseUrl` starts at one ([`rooted_target`]). A
///   `baseUrl` that is not a string stays.
/// - `"moduleResolution": "node"` becomes `"bundler"`, with the two settings
///   that keep `node` behaviour, when `module` is one that the compilers
///   before TypeScript 7 accept with `bundler`; otherwise the file keeps it,
///   so that the SDK the scene was written for still builds it.
fn correction_steps(tsconfig: &Path, text: &str) -> Vec<Step> {
    let Chain {
        files, complete, ..
    } = read_config(tsconfig, Some(text));
    let Some((own, extended)) = files.split_last().filter(|(own, _)| own.file == tsconfig) else {
        return Vec::new();
    };
    let has = |value: Option<&JsValue>| value.is_some_and(|value| *value != JsValue::Null);
    let value_in = |config: &'_ Config, option: &str| {
        let found = config.options.iter().find(|(key, _)| key == option);
        found.map(|(_, value)| value.clone())
    };
    let own_value = |option: &str| value_in(own, option);
    let sets = |option: &str| has(own_value(option).as_ref());
    // What applies, and what would once the scene's file does not set it,
    // comes from a file the scene extends.
    let inherited = |option: &str| match own_value(option) {
        None => has(setting(extended, option).map(|(_, value)| value)),
        Some(_) => {
            sets(option)
                && extended
                    .iter()
                    .any(|config| has(value_in(config, option).as_ref()))
        }
    };
    let mut steps = Vec::new();

    let alone = complete && !inherited("baseUrl") && !(inherited("paths") && !sets("paths"));
    let here = folder(tsconfig);
    let tree = syntax_tree(text);
    let written = tree
        .as_ref()
        .and_then(|root| member(root, "compilerOptions"))
        .map(|(_, options)| &options.value);
    // The entry that stands for the names baseUrl resolved: a baseUrl that
    // is not a string names no folder, and stays.
    let base = base_url(&files).filter(|_| alone && sets("baseUrl"));
    let star = base.map(|base| {
        let target = match rooted_base_url(&files) {
            Some(far) => rooted_target(far, "*"),
            None => relative_target(&here, &base.join("*")),
        };
        ("*".to_string(), vec![target])
    });
    // These are found with baseUrl, which the steps below take away.
    let replacements = paths_replacements(&files);

    // A `paths` that the file sets to null: the object is written in its
    // place, after baseUrl goes.
    let cleared =
        !sets("paths") && written.is_some_and(|options| member(options, "paths").is_some());
    match &star {
        Some(entry) if !sets("paths") && !cleared => {
            let paths = paths_object(std::slice::from_ref(entry));
            steps.push(Step::Replace("baseUrl", format!("\"paths\": {paths}")));
        }
        Some(_) => steps.push(Step::Remove("baseUrl")),
        None => {}
    }
    for option in ["downlevelIteration"].into_iter().chain(UNKNOWN_OPTIONS) {
        if sets(option) {
            steps.push(Step::Remove(option));
        }
    }
    let resolution = own_value("moduleResolution");
    let module = setting(&files, "module").and_then(|(_, value)| value.as_str());
    let old = resolution.as_ref().and_then(JsValue::as_str);
    if old.is_some_and(node_resolution) && module.is_some_and(es_module) {
        steps.push(Step::Set("moduleResolution", "\"bundler\"".to_string()));
        for option in AS_NODE {
            if own_value(option).is_none() {
                steps.push(Step::Set(option, "false".to_string()));
            }
        }
    }

    if alone && sets("paths") {
        let entries = written
            .and_then(|options| member(options, "paths"))
            .and_then(|(_, paths)| members(&paths.value))
            .unwrap_or_default();
        let replacements: std::collections::HashMap<&str, &str> = replacements
            .iter()
            .map(|(old, new)| (old.as_str(), new.as_str()))
            .collect();
        let replacement = |target: &Node| {
            let Kind::Scalar(Some(text)) = &target.kind else {
                return None;
            };
            replacements.get(text.as_str()).map(|new| quoted(new))
        };
        for (index, entry) in entries.iter().enumerate() {
            match &entry.value.kind {
                Kind::Array(items) => {
                    for (item, target) in items.iter().enumerate() {
                        if let Some(new) = replacement(target) {
                            steps.push(Step::Target(index, Some(item), new));
                        }
                    }
                }
                _ => {
                    if let Some(new) = replacement(&entry.value) {
                        steps.push(Step::Target(index, None, new));
                    }
                }
            }
        }
        if let Some(entry) = star.filter(|_| !entries.iter().any(|entry| entry.key == "*")) {
            steps.push(Step::Path(paths_entry(&entry)));
        }
    } else if let Some(entry) = star.filter(|_| cleared) {
        steps.push(Step::Set("paths", paths_object(&[entry])));
    }
    steps
}

/// Whether `corrected` says what `original` says with each step made to its
/// `compilerOptions`, and nothing else: both texts are parsed, the steps are
/// made to the document of the first, and the two documents are compared,
/// the members of an object in any order. An edit of the text that puts a
/// member in another object than the step names, or that changes another
/// value, does not hold: the file is then left as it is.
fn steps_hold(original: &str, corrected: &str, steps: &[Step]) -> bool {
    use serde_json::{Map, Value};
    let (Some(meant), Some(got)) = (parse(original), parse(corrected)) else {
        return false;
    };
    let (Some(mut meant), Some(got)) = (json(&meant), json(&got)) else {
        return false;
    };
    let tree = syntax_tree(original);
    let entries = tree
        .as_ref()
        .and_then(|root| member(root, "compilerOptions"))
        .and_then(|(_, options)| member(&options.value, "paths"))
        .and_then(|(_, paths)| members(&paths.value))
        .unwrap_or_default();
    // Of two entries with one name the last one applies: a target of an
    // earlier one changes no setting.
    let applied: std::collections::HashMap<&str, usize> = entries
        .iter()
        .enumerate()
        .map(|(index, entry)| (entry.key.as_str(), index))
        .collect();
    // A member a step writes, as the object `{ member }`.
    let written = |text: &str| serde_json::from_str::<Map<String, Value>>(&format!("{{{text}}}"));
    let made = (|| {
        let options = meant.get_mut("compilerOptions")?.as_object_mut()?;
        for step in steps {
            match step {
                Step::Remove(name) => drop(options.remove(*name)),
                Step::Replace(name, by) => {
                    options.remove(*name);
                    options.extend(written(by).ok()?);
                }
                Step::Set(name, value) => {
                    let value = serde_json::from_str(value).ok()?;
                    options.insert((*name).to_string(), value);
                }
                Step::Path(entry) => {
                    let paths = options.get_mut("paths")?.as_object_mut()?;
                    paths.extend(written(entry).ok()?);
                }
                Step::Target(entry, item, value) => {
                    let key = entries.get(*entry)?.key.as_str();
                    if applied.get(key) != Some(entry) {
                        continue;
                    }
                    let value: Value = serde_json::from_str(value).ok()?;
                    let paths = options.get_mut("paths")?.as_object_mut()?;
                    match item {
                        Some(item) => *paths.get_mut(key)?.as_array_mut()?.get_mut(*item)? = value,
                        None => drop(paths.insert(key.to_string(), value)),
                    }
                }
            }
        }
        Some(())
    })();
    made.is_some() && got == meant
}

/// The scene's own tsconfig.json, in the folder `root`, as TypeScript 7
/// accepts it, with one edit for each change. The rest of the file is kept as
/// it is: comments, trailing commas, indentation, line endings and a byte
/// order mark. None when the file needs no edit, or gets none: the type
/// checker reports a file it cannot read, and why a file that is there gets
/// no edit is said with `--verbose` ([`correction_or_why_not`]). The edits
/// are made to the text; the result is then parsed and compared with what
/// the steps mean ([`steps_hold`]), and a result that says anything else is
/// not given.
pub fn correction(root: &Path) -> Option<Correction> {
    match correction_or_why_not(root) {
        Ok(correction) => correction,
        Err(reason) => {
            tracing::info!("{FILE} is left as it is: {reason}");
            None
        }
    }
}

/// [`correction`], or why a file that is there gets no edit: it is not read
/// ([`read_file`]), or an edit does not apply to its text.
fn correction_or_why_not(root: &Path) -> Result<Option<Correction>, String> {
    let tsconfig = root.join(FILE);
    if !tsconfig.is_file() {
        return Ok(None);
    }
    let not_read = || {
        format!(
            "it is not read: it cannot be opened, is over {FILE_BYTES} bytes, is not JSON with \
             comments, or has a root, a compilerOptions or a paths that is not an object"
        )
    };
    let read = read_capped(&tsconfig).and_then(|bytes| String::from_utf8(bytes).ok());
    let original = read.ok_or_else(not_read)?;
    read_file(&tsconfig, Some(&original)).ok_or_else(not_read)?;
    let mut text = original.clone();
    let mut edits = Vec::new();
    let mut edit = |from, to, name, into| {
        let file = FILE.to_string();
        edits.push(Edit {
            file,
            from,
            to,
            name,
            into,
        });
    };
    let steps = correction_steps(&tsconfig, &original);
    // The targets of `paths` follow one another: one reading for all.
    let target = |step: &Step| matches!(step, Step::Target(..));
    for group in steps.chunk_by(|a, b| target(a) && target(b)) {
        if group.iter().all(target) {
            let (after, changes) = apply_targets(&text, group)?;
            text = after;
            for (from, to) in changes {
                edit(from, to, None, None);
            }
        } else {
            for step in group {
                let (after, changes) = apply(&text, step)?;
                text = after;
                for Change {
                    from,
                    to,
                    name,
                    into,
                } in changes
                {
                    edit(from, to, name, into);
                }
            }
        }
    }
    if !steps.is_empty() && !steps_hold(&original, &text, &steps) {
        return Err("the edits would leave other settings than the ones they are for".to_string());
    }
    Ok((text != original).then_some(Correction {
        original,
        corrected: text,
        edits,
    }))
}

/// The effective configuration of a scene: what its tsconfig.json and the
/// files it extends say, as TypeScript 7 reads them.
pub struct Effective {
    /// The document of a tsconfig file with no `extends`: every setting of
    /// the chain, each file and folder as an absolute path with `/`.
    pub config: serde_json::Value,
    /// Whether the chain has a setting that TypeScript 7 rejects or reads
    /// another way than the compiler the scene was written for, or a file
    /// that the bundler does not take ([`Chain::plain`]). When it has none,
    /// the scene's own file means the same to the compiler and the bundler.
    pub neutral: bool,
}

/// `value` for serde_json: a list and an object by their members, these in
/// the order JavaScript keeps them, and any other value as
/// [`jsjson::stringify`] writes it. A number it does not write, one below
/// 1e-6 or from 1e21, is taken as the file has it. None for a value that
/// cannot be converted: no other value stands in for it.
fn json(value: &JsValue) -> Option<serde_json::Value> {
    use serde_json::Value;
    match value {
        JsValue::Array(all) => all
            .iter()
            .map(json)
            .collect::<Option<_>>()
            .map(Value::Array),
        JsValue::Object(members) => {
            let names = members
                .iter()
                .map(|(name, _)| (name.clone(), JsValue::Null));
            let names = jsjson::stringify(&JsValue::Object(names.collect())).ok()?;
            let mut object: serde_json::Map<String, Value> = serde_json::from_str(&names).ok()?;
            for (name, value) in members {
                object.insert(name.clone(), json(value)?);
            }
            Some(Value::Object(object))
        }
        scalar => match (jsjson::stringify(scalar), scalar) {
            (Ok(text), _) => serde_json::from_str(&text).ok(),
            (Err(_), JsValue::Number(number)) => {
                serde_json::Number::from_f64(*number).map(Value::Number)
            }
            (Err(_), _) => None,
        },
    }
}

/// [`Effective`] for a chain, the scene's tsconfig.json last:
/// - a removed option, or one TypeScript 7 does not know, is left out;
/// - `"moduleResolution": "node"` is `"bundler"` with
///   `resolvePackageJsonExports` and `resolvePackageJsonImports` false, which
///   finds the same files;
/// - `strict` is false when no file sets it, as it was before TypeScript 7;
/// - `paths` targets point where they did with `baseUrl`, and `"*"` stands
///   for the names that `baseUrl` resolved, unless `paths` has a `"*"`
///   entry: the names it matches never reached `baseUrl`, and the correction
///   of the scene's file keeps that entry as it is too.
fn effective_config(tsconfig: &Path, files: &[Config]) -> Option<Effective> {
    use serde_json::{Map, Value};
    let root = folder(tsconfig);
    // A file or a glob, from the folder of the file of the chain that names it.
    let absolute = |file: &Path, value: &JsValue| match value.as_str() {
        None => json(value),
        Some(text) => Some(Value::String(posix(&located(&root, file, text)))),
    };
    let list = |file: &Path, value: &JsValue| {
        let all = targets(value).iter().map(|each| absolute(file, each));
        all.collect::<Option<_>>().map(Value::Array)
    };
    let has = |value: &JsValue| *value != JsValue::Null;
    let applies = |option: &str| setting(files, option).is_some_and(|(_, value)| has(value));

    // A file overrides the files it extends, and a setting keeps the place
    // the first file gave it.
    let mut settings: Vec<(&str, &Path, &JsValue)> = Vec::new();
    let mut places = std::collections::HashMap::new();
    for config in files {
        for (name, value) in &config.options {
            match places.get(name.as_str()) {
                Some(&at) => settings[at] = (name.as_str(), config.file.as_path(), value),
                None => {
                    places.insert(name.as_str(), settings.len());
                    settings.push((name.as_str(), config.file.as_path(), value));
                }
            }
        }
    }
    let mut options = Map::new();
    for (name, file, value) in settings {
        let value = match (PATH_OPTIONS.contains(&name), value) {
            (_, JsValue::Null) => continue,
            (false, _) => json(value)?,
            (true, JsValue::Array(_)) => list(file, value)?,
            (true, _) => absolute(file, value)?,
        };
        options.insert(name.to_string(), value);
    }

    let mut neutral = false;
    for option in REMOVED_OPTIONS {
        neutral |= applies(option);
        options.remove(option);
    }
    for option in UNKNOWN_OPTIONS {
        let set = |config: &Config| {
            config
                .options
                .iter()
                .any(|(key, at)| key == option && has(at))
        };
        neutral |= files.iter().any(set);
        options.remove(option);
    }
    let resolution = options.get("moduleResolution").and_then(Value::as_str);
    if resolution.is_some_and(node_resolution) {
        neutral = true;
        options.insert("moduleResolution".into(), "bundler".into());
        for option in AS_NODE {
            options.insert(option.into(), false.into());
        }
    }
    if !applies("strict") {
        neutral = true;
        options.insert("strict".into(), false.into());
    }
    let base = base_url(files);
    if applies("paths") || applies("baseUrl") {
        let mut paths = Map::new();
        if let Some((file, value)) = setting(files, "paths").filter(|(_, value)| has(value)) {
            neutral |= !paths_replacements(files).is_empty();
            // A target was relative to baseUrl; without it, to the folder of
            // the file that has `paths`.
            let from = base.clone().unwrap_or_else(|| folder(file)).join(FILE);
            if let JsValue::Object(entries) = value {
                for (key, at) in entries {
                    paths.insert(key.clone(), list(&from, at)?);
                }
            }
        }
        if let Some(base) = &base
            && !paths.contains_key("*")
        {
            let star = Value::String(posix(&base.join("*")));
            paths.insert("*".into(), Value::Array(vec![star]));
        }
        options.insert("paths".into(), Value::Object(paths));
    }
    if !applies("rootDir") && OUTPUT_OPTIONS.iter().any(|option| applies(option)) {
        options.insert("rootDir".into(), posix(&root).into());
    }

    // `files`, `include` and `exclude` are those of the nearest file of the
    // chain that has them.
    let nearest = |name: &str| {
        let mut all = files.iter().rev();
        all.find_map(|config| Some((config.file.as_path(), config.doc.get(name)?)))
    };
    let below = |name: &str| Value::String(posix(&root.join(name)));
    let mut config = Map::new();
    let named = nearest("files");
    if let Some((file, value)) = named {
        config.insert("files".into(), list(file, value)?);
    }
    match nearest("include") {
        Some((file, value)) => drop(config.insert("include".into(), list(file, value)?)),
        None if named.is_none() => {
            drop(config.insert("include".into(), Value::Array(vec![below("**/*")])))
        }
        None => {}
    }
    let exclude = match nearest("exclude") {
        Some((file, value)) => list(file, value)?,
        None => {
            let packages = ["node_modules", "bower_components", "jspm_packages"].map(below);
            let outputs = ["outDir", "declarationDir"].map(|option| options.get(option).cloned());
            Value::Array(
                packages
                    .into_iter()
                    .chain(outputs.into_iter().flatten())
                    .collect(),
            )
        }
    };
    config.insert("exclude".into(), exclude);
    if let Some(own) = files.last() {
        if let Some(JsValue::Array(references)) = own.doc.get("references") {
            let reference = |each: &JsValue| match each {
                JsValue::Object(members) => {
                    let member = |(key, at): &(String, JsValue)| {
                        let value = match key == "path" {
                            true => absolute(tsconfig, at),
                            false => json(at),
                        };
                        Some((key.clone(), value?))
                    };
                    let members = members.iter().map(member);
                    members.collect::<Option<_>>().map(Value::Object)
                }
                other => json(other),
            };
            let references = references.iter().map(reference);
            let references = references.collect::<Option<_>>()?;
            config.insert("references".into(), Value::Array(references));
        }
        if let Some(watch) = own.doc.get("watchOptions") {
            config.insert("watchOptions".into(), json(watch)?);
        }
    }
    config.insert("compilerOptions".into(), Value::Object(options));
    Some(Effective {
        config: Value::Object(config),
        neutral,
    })
}

/// [`Effective`] for the scene in `root`, from its tsconfig.json as it is on
/// disk. None when the chain is not complete ([`Chain::complete`]), or holds
/// a value that cannot be converted ([`json`]).
pub fn effective(root: &Path) -> Option<Effective> {
    let tsconfig = root.join(FILE);
    let chain = read_config(&tsconfig, None);
    let mut effective = (chain.complete && !chain.files.is_empty())
        .then(|| effective_config(&tsconfig, &chain.files))
        .flatten()?;
    effective.neutral |= !chain.plain;
    Some(effective)
}

/// The first member of the file that holds the effective configuration: it
/// is a tsconfig file a person may open, from a line of the compiler.
const WRITTEN_BY: &str = "Written by dcl-scene-cli on every build, for the type check and the \
                          bundler: the settings of tsconfig.json and of the files it extends, as \
                          TypeScript 7 reads them. Edit that file, not this one.";

/// The text of the file that holds `config`.
fn effective_text(config: &serde_json::Value) -> String {
    let mut document = serde_json::Map::new();
    document.insert("//".into(), WRITTEN_BY.into());
    if let serde_json::Value::Object(members) = config {
        document.extend(members.clone());
    }
    let text = serde_json::to_string_pretty(&document).unwrap_or_default();
    format!("{text}\n")
}

/// Whether `file` is a plain file that holds `text`. A link, a folder or a
/// file of another length does not hold it, and is not read: at most the
/// length of `text` is read from what is there.
fn holds(file: &Path, text: &str) -> bool {
    use std::io::Read;
    let length = u64::try_from(text.len()).unwrap_or(u64::MAX);
    let plain = |meta: std::fs::Metadata| meta.is_file() && meta.len() == length;
    if !std::fs::symlink_metadata(file).is_ok_and(plain) {
        return false;
    }
    let mut was = Vec::with_capacity(text.len());
    let opened = std::fs::File::open(file).ok();
    let opened = opened.filter(|opened| opened.metadata().is_ok_and(plain));
    let read = opened.map(|opened| opened.take(length.saturating_add(1)).read_to_end(&mut was));
    matches!(read, Some(Ok(_))) && was == text.as_bytes()
}

/// Writes `text` to [`effective_file`] of the scene at `root` unless the
/// file holds it ([`holds`]), through a rename: a compiler that reads the
/// file never reads half of it, and whatever else is under that name is
/// replaced without being read. The folder it is in ignores itself, as for
/// the check's stamp, and is the scene's own: a link in its place is not
/// written through ([`crate::check_stamp::cache_dir`]).
fn write_effective(root: &Path, text: &str) -> std::io::Result<()> {
    let not_own = || std::io::Error::other(".dcl-cache is not a folder of the scene");
    crate::check_stamp::cache_dir(root).ok_or_else(not_own)?;
    if holds(&effective_file(root), text) {
        return Ok(());
    }
    crate::check_stamp::write_in_cache(root, EFFECTIVE_NAME, text.as_bytes())
}

/// The tsconfig file that the type checker and the bundler read for the
/// scene in `root`. It is the scene's own tsconfig.json when TypeScript 7
/// reads it as the compiler the scene was written for did. Otherwise it is
/// [`effective_file`], which this writes when its text is not the one on disk:
/// nothing else in the scene's folder changes, nothing is said, and the scene
/// builds. A chain that cannot be read, or a cache folder that cannot be
/// written or is a link, leaves the scene's own file: the type checker
/// reports what is wrong with it, and [`not_effective`] says why it got that
/// file.
pub fn config_file(root: &Path) -> PathBuf {
    // One write at a time: a build and the check beside it ask at once.
    let _one = writing();
    let own = root.join(FILE);
    let Some(effective) = effective(root).filter(|effective| effective.neutral) else {
        return own;
    };
    let file = effective_file(root);
    match write_effective(root, &effective_text(&effective.config)) {
        Ok(()) => file,
        Err(_) => own,
    }
}

/// Why the compiler reads the scene's own tsconfig.json although its chain
/// has settings TypeScript 7 rejects, when that is so: the step of a failed
/// check that reports such a setting.
pub fn not_effective(root: &Path) -> Option<String> {
    let Some(effective) = effective(root) else {
        return Some(format!(
            "correct tsconfig.json or the file it extends that is not read: one is missing \
             (correct \"extends\", or install the package that has the file), is over \
             {FILE_BYTES} bytes, is not JSON with comments, or has a compilerOptions, a paths or \
             an extends of the wrong shape; until then the compiler gets tsconfig.json as it is"
        ));
    };
    if !effective.neutral {
        return None;
    }
    let _one = writing();
    let failed = write_effective(root, &effective_text(&effective.config)).err()?;
    let failed = crate::ux::concise_cause(&failed.into());
    Some(format!(
        "make the scene's folder writable: dcl-scene-cli keeps the settings of tsconfig.json as \
         TypeScript 7 takes them in {CACHE_DIR}/{EFFECTIVE_NAME}, and could not write it ({failed})"
    ))
}

const NOT_OWN: &str = "the file is outside the scene's folder or under node_modules";

/// Writes the scene's own tsconfig.json through a temporary file in the same
/// folder and a rename, so that a write that fails leaves the file as it was;
/// the mode is kept. The temporary file is made by this call alone, under a
/// name nobody can tell in advance: a file or a link that is there is never
/// written to. A file that is not the scene's own is never written: one
/// outside the scene's folder, as a link may be, or one under node_modules.
/// Nor is a file that no longer has the bytes the correction was worked out
/// from, as when the creator saved it meanwhile: it is read again just
/// before the rename, and left when it differs ([`SAVED`]).
/// Gives the file it wrote, or why it wrote none, in the words the other
/// lines of this tool give a cause in ([`crate::ux::concise_cause`]).
fn write(tsconfig: &Path, root: &Path, correction: &Correction) -> Result<PathBuf, String> {
    use std::io::Write;
    let reason = |e: std::io::Error| crate::ux::concise_cause(&e.into());
    let file = dunce::canonicalize(tsconfig).map_err(reason)?;
    let root = dunce::canonicalize(root).map_err(reason)?;
    let packaged = file
        .components()
        .any(|part| part.as_os_str() == "node_modules");
    if packaged || file.strip_prefix(&root).is_err() {
        return Err(NOT_OWN.to_string());
    }
    // A rename replaces a file that is read-only: the person who made it so
    // is asked first.
    let open = std::fs::File::options().write(true).open(&file);
    let permissions = open
        .and_then(|file| file.metadata())
        .map_err(reason)?
        .permissions();
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let folder = file.parent().unwrap_or(&root);
    let written = (|| {
        let mut temporary = tempfile::Builder::new()
            .prefix(&format!(".{name}."))
            .suffix(".tmp")
            .tempfile_in(folder)?;
        temporary.write_all(correction.corrected.as_bytes())?;
        temporary.as_file().set_permissions(permissions)?;
        // The file as it is now: a save since it was read is not lost.
        if read_capped(&file).as_deref() != Some(correction.original.as_bytes()) {
            return Ok(false);
        }
        // A failed rename takes the temporary file with it.
        temporary.persist(&file)?;
        Ok(true)
    })();
    match written.map_err(reason)? {
        true => Ok(file),
        false => Err(SAVED.to_string()),
    }
}

/// Why a file that was saved while its edits were worked out is left.
const SAVED: &str = "it was saved while its edits were worked out: the next build makes them";

/// What [`correct`] did: the edits it wrote, and why it wrote none when the
/// file needs edits and could not be written.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Outcome {
    pub edits: Vec<Edit>,
    pub not_written: Option<String>,
}

/// One write of a scene's tsconfig.json, or of its effective configuration,
/// at a time: two builds of a scene, and a build and the check beside it,
/// may run in one process.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn writing() -> std::sync::MutexGuard<'static, ()> {
    WRITING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Makes the settings of the scene's own tsconfig.json, in `root`, ones that
/// TypeScript 7 accepts ([`correction`]). A file that needs no edit is not
/// written, so a second call does nothing. A file that cannot be written is
/// left as it is: the build does not depend on the edit ([`config_file`]).
pub fn correct(root: &Path) -> Outcome {
    let _one = writing();
    let Some(correction) = correction(root) else {
        return Outcome::default();
    };
    match write(&root.join(FILE), root, &correction) {
        Ok(_) => Outcome {
            edits: correction.edits,
            not_written: None,
        },
        Err(reason) => Outcome {
            edits: Vec::new(),
            not_written: Some(reason),
        },
    }
}

/// `text` on one line: each run of white space is one space.
fn one_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match js_space(c) {
            true if out.ends_with(' ') => {}
            true => out.push(' '),
            false => out.push(c),
        }
    }
    out
}

/// One line for an edit, for the person who asked for the details: the file,
/// the text that was there and the text that is there now.
fn line(edit: &Edit) -> String {
    let Edit {
        file,
        from,
        to,
        into,
        ..
    } = edit;
    let (from, to) = (one_line(from), one_line(to));
    match (from.is_empty(), to.is_empty(), into) {
        (_, true, _) => format!("{file}: removed {from}"),
        (true, _, Some(into)) => format!("{file}: added {to} to \"{into}\""),
        (true, _, None) => format!("{file}: added {to}"),
        _ => format!("{file}: changed {from} to {to}"),
    }
}

/// What one edit did, in a few words: a part of the one line that says the
/// file changed.
fn summary(edit: &Edit) -> String {
    let (from, to) = (one_line(&edit.from), one_line(&edit.to));
    match (edit.name, edit.into) {
        (name, _) if to.is_empty() => format!("removed {}", name.unwrap_or(&from)),
        (_, Some(into)) if from.is_empty() => format!("added {to} to {into}"),
        _ if from.is_empty() => format!("added {to}"),
        (Some(name), _) if !to.starts_with(&format!("\"{name}\"")) => {
            format!("replaced {name} with {to}")
        }
        (Some(name), _) => {
            let value = to.split_once(':').map_or(to.as_str(), |(_, value)| value);
            format!("{name} is now {}", value.trim())
        }
        _ => format!("{from} is now {to}"),
    }
}

/// The one line for a tsconfig.json that was changed, in the words of
/// `@dcl/sdk-commands`: the file, from the scene's folder, and each edit.
pub fn updated_line(edits: &[Edit]) -> String {
    // A setting that was removed more than once in a row is said once, with
    // the number of times.
    let again = |one: &Edit, next: &Edit| {
        one.to.is_empty() && next.to.is_empty() && one.name.is_some() && one.name == next.name
    };
    let said = |all: &[Edit]| match all.len() {
        1 => summary(&all[0]),
        times => format!("{} ({times} times)", summary(&all[0])),
    };
    let changes: Vec<String> = edits.chunk_by(again).map(said).collect();
    format!("{FILE}: updated for TypeScript 7 ({})", changes.join("; "))
}

/// The one line for a tsconfig.json that needs edits and could not be
/// written.
pub fn not_updated_line(reason: &str) -> String {
    format!("{FILE}: not updated for TypeScript 7, the build goes on without the edit ({reason})")
}

/// What a build does with a scene's tsconfig.json before it reads it.
#[derive(Debug, PartialEq, Eq)]
pub struct Prepared {
    /// The edits written to the scene's own file.
    pub edits: Vec<Edit>,
    /// Why none was written, when the file needs edits.
    pub not_written: Option<String>,
    /// The file the type checker and the bundler read ([`config_file`]).
    pub config: PathBuf,
}

/// [`correct`], then [`config_file`], when `edit` is true. When it is false
/// (`--no-tsconfig-edit`) the scene's own file is neither written nor spoken
/// of, whatever it sets: [`config_file`] alone, which gives the compiler the
/// configuration of the file as it is, as for a file that cannot be written.
pub fn prepare_with(root: &Path, edit: bool) -> Prepared {
    let Outcome { edits, not_written } = match edit {
        true => correct(root),
        false => Outcome::default(),
    };
    Prepared {
        edits,
        not_written,
        config: config_file(root),
    }
}

/// `1` in the environment is `--no-tsconfig-edit`, for this tool and for
/// `@dcl/sdk-commands`: a build sets it to `1` or `0` for the scene's
/// `scripts.build`, so that a tool the script starts does as this run does.
pub const NO_EDIT_ENV: &str = "DCL_NO_TSCONFIG_EDIT";

/// Whether the environment asks for `--no-tsconfig-edit` ([`NO_EDIT_ENV`]).
pub fn no_edit_in_env() -> bool {
    std::env::var_os(NO_EDIT_ENV).is_some_and(|value| value == "1")
}

/// [`prepare_with`] for a build, a preview or a deploy; `edit` is false with
/// `--no-tsconfig-edit` ([`crate::build::BuildOptions::no_tsconfig_edit`]).
/// A file that was changed is said in one line ([`updated_line`]), and each
/// edit in a line of its own with `--verbose`. The line is printed on a run
/// with no narration as well (`--json`, `deploy --programmatic`), on stderr
/// there. A file that needs edits and could not be written is said with
/// `--verbose` only ([`not_updated_line`]): the build goes on, with the
/// configuration the edits would give. A file that needs no edit, and what
/// the files it extends set, are not spoken of.
pub fn prepare_and_say(root: &Path, edit: bool) -> Prepared {
    let prepared = prepare_with(root, edit);
    if !prepared.edits.is_empty() {
        crate::ux::note_edit(updated_line(&prepared.edits));
    }
    if crate::ux::verbose() {
        for edit in &prepared.edits {
            crate::ux::note_edit(line(edit));
        }
        if let Some(reason) = &prepared.not_written {
            crate::ux::note_instead(not_updated_line(reason));
        }
    }
    prepared
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A scene's folder with this tsconfig.json; the folder goes with the
    /// first value.
    fn scene(tsconfig: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join(FILE), tsconfig).unwrap();
        (dir, root)
    }

    fn names(root: &Path) -> Vec<String> {
        let all = std::fs::read_dir(root).unwrap();
        let mut all: Vec<String> = all
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        all.sort();
        all
    }

    /// What `run` gives, and how many times it read the text of a file
    /// into tokens ([`READINGS`]).
    fn counted<T>(run: impl FnOnce() -> T) -> (T, usize) {
        let before = READINGS.with(std::cell::Cell::get);
        let result = run();
        (result, READINGS.with(std::cell::Cell::get) - before)
    }

    const OLD: &str = "{\n  \"compilerOptions\": {\n    \"strict\": true,\n    \
                       \"downlevelIteration\": true\n  }\n}\n";
    const NEW: &str = "{\n  \"compilerOptions\": {\n    \"strict\": true\n  }\n}\n";

    #[test]
    fn a_second_run_writes_nothing_and_reports_no_edit() {
        let (_dir, root) = scene(OLD);
        let first = correct(&root);
        assert_eq!(
            first.edits,
            [Edit {
                file: "tsconfig.json".to_string(),
                from: "\"downlevelIteration\": true".to_string(),
                to: String::new(),
                name: Some("downlevelIteration"),
                into: None,
            }]
        );
        assert_eq!(first.not_written, None);
        let file = root.join(FILE);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), NEW);
        assert_eq!(names(&root), [FILE], "no temporary file is left");
        let written = std::fs::metadata(&file).unwrap().modified().unwrap();

        assert_eq!(correct(&root), Outcome::default());
        assert!(correction(&root).is_none());
        let after = std::fs::metadata(&file).unwrap().modified().unwrap();
        assert_eq!(after, written, "a file that needs no edit is not written");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), NEW);
    }

    #[test]
    fn a_byte_order_mark_line_endings_and_comments_are_kept() {
        let old = "\u{feff}{\r\n\t// the scene\r\n\t\"compilerOptions\": {\r\n\t\t\"module\": \
                   \"esnext\", /* kept */\r\n\t\t\"moduleResolution\": \"node\", // old\r\n\t},\r\n}\r\n";
        let (_dir, root) = scene(old);
        let outcome = correct(&root);
        assert_eq!(outcome.edits.len(), 3, "{outcome:?}");
        let new = "\"bundler\", // old\r\n\t\t\"resolvePackageJsonExports\": \
                   false,\r\n\t\t\"resolvePackageJsonImports\": false,";
        assert_eq!(
            std::fs::read_to_string(root.join(FILE)).unwrap(),
            old.replace("\"node\", // old", new)
        );
    }

    /// `bundler` is not written when no file names a `module`: the compilers
    /// before TypeScript 7 reject it there, and the SDK the scene was written
    /// for has to keep building the file. The compiler gets it all the same.
    #[test]
    fn module_resolution_node_stays_when_no_file_names_a_module() {
        let old = "{ \"compilerOptions\": { \"moduleResolution\": \"node\" } }";
        let (_dir, root) = scene(old);
        assert_eq!(correct(&root), Outcome::default());
        assert_eq!(std::fs::read_to_string(root.join(FILE)).unwrap(), old);
        let effective = effective(&root).unwrap();
        assert!(effective.neutral);
        let options = &effective.config["compilerOptions"];
        assert_eq!(options["moduleResolution"], "bundler", "{options}");
        assert_eq!(options["resolvePackageJsonExports"], false, "{options}");
        assert_eq!(options["resolvePackageJsonImports"], false, "{options}");
    }

    /// An option that names a file or a folder is from the folder of the
    /// file of the chain that sets it, and from the scene's folder when it
    /// starts with `${configDir}`: the effective configuration, which is in
    /// another folder, has each as a whole path.
    #[test]
    fn a_path_option_is_from_the_folder_of_the_file_that_sets_it() {
        let (_dir, root) = scene(
            "{ \"extends\": \"./config/base.json\", \"compilerOptions\": { \"typeRoots\": \
             [\"./types\", \"${configDir}/more\"] } }",
        );
        std::fs::create_dir(root.join("config")).unwrap();
        std::fs::write(
            root.join("config/base.json"),
            "{ \"compilerOptions\": { \"rootDirs\": [\"../src\", \"generated\"], \"outDir\": \
             \"${configDir}/out\", \"tsBuildInfoFile\": \"./info\", \"downlevelIteration\": true } }",
        )
        .unwrap();
        let effective = effective(&root).unwrap();
        assert!(effective.neutral);
        let at = |below: &str| posix(&root.join(below));
        assert_eq!(
            effective.config["compilerOptions"],
            serde_json::json!({
                "rootDirs": [at("src"), at("config/generated")],
                "outDir": at("out"),
                "tsBuildInfoFile": at("config/info"),
                "typeRoots": [at("types"), at("more")],
                "strict": false,
                "rootDir": posix(&root),
            })
        );
        let excluded = effective.config["exclude"].as_array().unwrap();
        assert!(
            excluded.contains(&serde_json::json!(at("out"))),
            "{excluded:?}"
        );
    }

    /// A path that starts at a root, with either slash, is where the
    /// compiler reads it: not below the folder of its file.
    #[test]
    fn a_path_that_starts_at_a_root_is_written_from_that_root() {
        let (_dir, root) = scene(
            r#"{ "compilerOptions": { "strict": true, "baseUrl": "src", "rootDirs": ["\\gen", "src"],
                 "paths": { "a/*": ["\\lib\\*", "/kit/*", "\\lib\\..\\up\\*", "b/*"] } },
                 "include": ["src", "\\elsewhere\\*.ts"] }"#,
        );
        let effective = effective(&root).unwrap();
        let at = |below: &str| posix(&root.join(below));
        // On Windows the drive of the scene's folder is in front of it.
        let far = |path: &str| posix(&lexical(&root.join(path)));
        assert_eq!(
            effective.config["compilerOptions"],
            serde_json::json!({
                "strict": true,
                "rootDirs": [far("/gen"), at("src")],
                "paths": {
                    "a/*": [far("/lib/*"), far("/kit/*"), far("/up/*"), at("src/b/*")],
                    "*": [at("src/*")],
                },
            })
        );
        assert_eq!(
            effective.config["include"],
            serde_json::json!([at("src"), far("/elsewhere/*.ts")])
        );
    }

    /// A file that the bundler's reader does not take as the compiler does
    /// is not plain: the chain gets the written configuration.
    #[test]
    fn a_name_given_twice_or_a_comment_a_carriage_return_ends_is_not_plain() {
        let plain = |text: &str| strict(text).unwrap().1;
        assert!(plain(
            r#"{ "compilerOptions": { "strict": true, "target": "es2020" } }"#
        ));
        // A name given twice in one object, also when one of the two is
        // written with an escape.
        for text in [
            r#"{ "compilerOptions": { "strict": true, "target": "es2020", "strict": true } }"#,
            r#"{ "compilerOptions": { "strict": true, "str\u0069ct": true } }"#,
            r#"{ "compilerOptions": { "strict": true }, "exclude": [], "exclude": [] }"#,
        ] {
            assert!(!plain(text), "{text}");
        }
        // One name in two objects, and one text twice in a list, are not a
        // name given twice.
        assert!(plain(
            r#"{ "compilerOptions": { "strict": true, "types": ["a", "a"],
                 "plugins": [{ "name": "a" }, { "name": "a" }], "paths": { "strict": ["./a"] } } }"#
        ));
        // A `//` comment that a carriage return ends; with a line feed after
        // it, or inside a block comment, it is the end of a line that a
        // strict reader takes.
        assert!(!plain(
            "{ // one\r  \"compilerOptions\": { \"strict\": true } }"
        ));
        assert!(!plain(
            "{ \"compilerOptions\": { \"strict\": true } } // one\r"
        ));
        assert!(plain(
            "{ // one\r\n  \"compilerOptions\": { \"strict\": true } }\r\n"
        ));
        assert!(plain(
            "{\r  /* one\r */ \"compilerOptions\": { \"strict\": true } }\r"
        ));
        let (_dir, root) =
            scene(r#"{ "compilerOptions": { "strict": true, "noEmit": true, "strict": true } }"#);
        assert!(effective(&root).unwrap().neutral);
        std::fs::write(
            root.join(FILE),
            "{ // one\r  \"compilerOptions\": { \"strict\": true } }",
        )
        .unwrap();
        assert!(effective(&root).unwrap().neutral);
        std::fs::write(
            root.join(FILE),
            r#"{ "compilerOptions": { "strict": true } }"#,
        )
        .unwrap();
        assert!(!effective(&root).unwrap().neutral);
    }

    /// What every published `@dcl/sdk` sets in the file a scene extends: no
    /// edit, no reason, and a configuration for the compiler without it.
    #[test]
    fn the_settings_of_an_extended_file_cause_no_edit_and_are_neutral_for_the_compiler() {
        let own = "{\n  \"extends\": \"@dcl/sdk/types/tsconfig.ecs7.json\",\n  \"include\": \
                   [\"src\"]\n}\n";
        let (_dir, root) = scene(own);
        let sdk = root.join("node_modules/@dcl/sdk/types");
        std::fs::create_dir_all(&sdk).unwrap();
        std::fs::write(
            sdk.join("tsconfig.ecs7.json"),
            "{ \"compilerOptions\": { \"module\": \"esnext\", \"moduleResolution\": \"node\", \
             \"strict\": true, \"downlevelIteration\": true, \"suppressExcessPropertyErrors\": \
             false, \"outDir\": \"../../../../bin\" } }",
        )
        .unwrap();
        let prepared = prepare_with(&root, true);
        assert_eq!((prepared.edits.len(), &prepared.not_written), (0, &None));
        assert_eq!(std::fs::read_to_string(root.join(FILE)).unwrap(), own);
        assert_eq!(prepared.config, effective_file(&root));
        assert_eq!(
            std::fs::read_to_string(root.join(".dcl-cache/.gitignore")).unwrap(),
            "*\n",
            "the folder of the effective configuration ignores itself"
        );

        let text = std::fs::read_to_string(&prepared.config).unwrap();
        let written: serde_json::Value = serde_json::from_str(&text).unwrap();
        let at = |below: &str| posix(&root.join(below));
        let expected = serde_json::json!({
            "//": WRITTEN_BY,
            "compilerOptions": {
                "module": "esnext",
                "moduleResolution": "bundler",
                "strict": true,
                "outDir": at("bin"),
                "resolvePackageJsonExports": false,
                "resolvePackageJsonImports": false,
                "rootDir": posix(&root),
            },
            "include": [at("src")],
            "exclude": [
                at("node_modules"), at("bower_components"), at("jspm_packages"), at("bin")
            ],
        });
        assert_eq!(written, expected, "{text}");

        // The same configuration is not written again.
        let time = |file: &Path| std::fs::metadata(file).unwrap().modified().unwrap();
        let was = time(&prepared.config);
        assert_eq!(prepare_with(&root, true), prepared);
        assert_eq!(time(&prepared.config), was);
        assert_eq!(not_effective(&root), None);

        // A file of the chain that is gone: the compiler reads the scene's
        // own file and reports it.
        std::fs::remove_file(sdk.join("tsconfig.ecs7.json")).unwrap();
        assert!(effective(&root).is_none());
        assert_eq!(config_file(&root), root.join(FILE));
        assert!(not_effective(&root).unwrap().contains("extends"));
    }

    /// A chain that TypeScript 7 reads as every compiler did: the compiler
    /// reads the scene's own file, and no other file is written.
    #[test]
    fn a_chain_with_nothing_to_neutralise_is_read_from_the_scenes_own_file() {
        let (_dir, root) = scene(
            "{ \"compilerOptions\": { \"module\": \"esnext\", \"strict\": true, \"paths\": { \
             \"@lib/*\": [\"./src/lib/*\"] } } }",
        );
        assert!(!effective(&root).unwrap().neutral);
        assert_eq!(prepare_with(&root, true).config, root.join(FILE));
        assert_eq!(names(&root), [FILE]);
    }

    /// The type checker reports a file that does not read as a tsconfig: the
    /// correction leaves it.
    #[test]
    fn a_file_that_does_not_parse_is_left_as_it_is() {
        for broken in [
            "{ \"compilerOptions\": { \"baseUrl\": \".\" ",
            "{ \"compilerOptions\": { \"baseUrl\": \".\", downlevelIteration: true } }",
            "",
        ] {
            let (_dir, root) = scene(broken);
            assert_eq!(correct(&root), Outcome::default(), "{broken}");
            assert_eq!(std::fs::read_to_string(root.join(FILE)).unwrap(), broken);
        }
        let (_dir, root) = scene("");
        std::fs::write(
            root.join(FILE),
            b"{ \"compilerOptions\": { \"baseUrl\": \"\xff\" } }",
        )
        .unwrap();
        assert_eq!(correct(&root), Outcome::default(), "not UTF-8");
        std::fs::remove_file(root.join(FILE)).unwrap();
        assert_eq!(correct(&root), Outcome::default(), "no file");
    }

    /// A file over [`FILE_BYTES`] is not read: the scene's own gets no edit,
    /// and one it extends leaves the chain incomplete.
    #[test]
    fn a_tsconfig_that_is_too_large_is_not_read() {
        let large = |text: &str| format!("{text}{}", " ".repeat(FILE_BYTES));
        let (_dir, root) = scene(&large(OLD));
        assert_eq!(correct(&root), Outcome::default());
        assert!(correction_or_why_not(&root).is_err());
        assert!(effective(&root).is_none());
        assert_eq!(config_file(&root), root.join(FILE));

        let own = "{ \"extends\": \"./base.json\", \"compilerOptions\": { \"baseUrl\": \".\", \
                   \"downlevelIteration\": true } }";
        let (_dir, root) = scene(own);
        std::fs::write(root.join("base.json"), large("{}")).unwrap();
        let edits = correct(&root).edits;
        assert_eq!(edits.len(), 1, "{edits:?}");
        assert_eq!(edits[0].name, Some("downlevelIteration"));
        assert!(effective(&root).is_none());
        std::fs::write(root.join("base.json"), "{}").unwrap();
        assert_eq!(
            correct(&root).edits.len(),
            1,
            "baseUrl, once the chain reads"
        );
        assert!(effective(&root).is_some());
    }

    /// A file whose root, `compilerOptions` or `paths` is not an object is
    /// not read: no edit, no effective configuration, and the reason for the
    /// person who asks. Absent and null are both fine.
    #[test]
    fn a_file_with_a_value_of_the_wrong_shape_is_not_read() {
        for wrong in [
            "{ \"compilerOptions\": { \"baseUrl\": \".\", \"paths\": [], \
             \"downlevelIteration\": true } }",
            "{ \"compilerOptions\": { \"downlevelIteration\": true, \"paths\": \"src\" } }",
            "{ \"compilerOptions\": [\"strict\"] }",
            "{ \"compilerOptions\": true }",
            "[{ \"compilerOptions\": { \"downlevelIteration\": true } }]",
            "null",
        ] {
            let (_dir, root) = scene(wrong);
            assert_eq!(correct(&root), Outcome::default(), "{wrong}");
            assert_eq!(std::fs::read_to_string(root.join(FILE)).unwrap(), wrong);
            let reason = correction_or_why_not(&root).err().expect(wrong);
            assert!(reason.contains("is not read"), "{reason}");
            assert!(effective(&root).is_none(), "{wrong}");
            assert_eq!(config_file(&root), root.join(FILE), "{wrong}");
            assert!(!root.join(".dcl-cache").exists(), "{wrong}");
        }
        for fine in [
            "{ \"compilerOptions\": null }",
            "{ \"compilerOptions\": { \"paths\": null, \"strict\": true } }",
            "{}",
        ] {
            let (_dir, root) = scene(fine);
            assert_eq!(
                correction_or_why_not(&root).map(|at| at.is_some()),
                Ok(false)
            );
            assert!(effective(&root).is_some(), "{fine}");
        }

        // A file the scene extends, of the wrong shape: as one that is
        // missing.
        let own = "{ \"extends\": \"./base.json\", \"compilerOptions\": { \"baseUrl\": \".\", \
                   \"downlevelIteration\": true } }";
        let (_dir, root) = scene(own);
        std::fs::write(root.join("base.json"), "{ \"compilerOptions\": [] }").unwrap();
        let edits = correct(&root).edits;
        assert_eq!(edits.len(), 1, "{edits:?}");
        assert_eq!(edits[0].name, Some("downlevelIteration"));
        assert!(effective(&root).is_none());
    }

    /// An `extends` that is not a string or a list of strings names no file:
    /// the chain is not complete, and the file gets the edits that do not
    /// depend on the rest of it.
    #[test]
    fn an_extends_of_the_wrong_shape_leaves_the_chain_incomplete() {
        for extends in ["null", "7", "{}", "[\"./base.json\", 7]", "[null]"] {
            let own = format!(
                "{{ \"extends\": {extends}, \"compilerOptions\": {{ \"baseUrl\": \".\", \
                 \"downlevelIteration\": true }} }}"
            );
            let (_dir, root) = scene(&own);
            std::fs::write(root.join("base.json"), "{}").unwrap();
            let edits = correct(&root).edits;
            assert_eq!(edits.len(), 1, "{extends}: {edits:?}");
            assert_eq!(edits[0].name, Some("downlevelIteration"), "{extends}");
            assert!(!chain(&root).complete, "{extends}");
            assert!(effective(&root).is_none(), "{extends}");
            assert_eq!(config_file(&root), root.join(FILE), "{extends}");
        }
        let (_dir, root) = scene("{ \"extends\": [], \"compilerOptions\": { \"strict\": true } }");
        assert!(chain(&root).complete, "a list of no file");
    }

    /// An edit that does not apply to the text is not made, and the reason
    /// is kept for the person who asks.
    #[test]
    fn a_step_that_does_not_apply_gives_its_reason() {
        let reason = |text: &str, step: Step| apply(text, &step).err().unwrap();
        let options = "{ \"compilerOptions\": { \"paths\": [] } }";
        assert_eq!(
            reason(options, Step::Path("\"*\": [\"./*\"]".into())),
            "paths is not an object a member can be added to"
        );
        assert_eq!(
            reason(options, Step::Remove("baseUrl")),
            "compilerOptions has no baseUrl"
        );
        assert_eq!(
            reason(options, Step::Target(0, None, "\"./a\"".into())),
            "paths is not an object a member can be added to"
        );
        assert_eq!(
            reason("{ \"compilerOptions\": [] }", Step::Remove("baseUrl")),
            "compilerOptions is not an object"
        );
        assert_eq!(
            reason("{}", Step::Remove("baseUrl")),
            "the file has no compilerOptions"
        );
        assert_eq!(
            reason("{ /* open", Step::Remove("baseUrl")),
            "the file is not JSON with comments"
        );
    }

    /// `--no-tsconfig-edit`: the file keeps its bytes, nothing is to be
    /// said, no marker is kept, and the compiler gets the configuration of
    /// the file as it is. Nothing that is written is under `node_modules`.
    #[test]
    fn without_the_edit_the_file_is_left_and_the_compiler_gets_its_configuration() {
        let old = "{\n  \"compilerOptions\": {\n    \"baseUrl\": \".\",\n    \
                   \"downlevelIteration\": true,\n    \"paths\": { \"@lib/*\": [\"src/lib/*\"] }\n  \
                   }\n}\n";
        let (_dir, root) = scene(old);
        for _ in 0..2 {
            let prepared = prepare_with(&root, false);
            assert_eq!((prepared.edits.len(), &prepared.not_written), (0, &None));
            assert_eq!(prepared.config, effective_file(&root));
            assert_eq!(std::fs::read_to_string(root.join(FILE)).unwrap(), old);
        }
        assert_eq!(names(&root), [".dcl-cache", FILE]);
        assert_eq!(
            names(&root.join(".dcl-cache")),
            [".gitignore", "tsconfig.json"]
        );
        let written = std::fs::read_to_string(effective_file(&root)).unwrap();
        let written: serde_json::Value = serde_json::from_str(&written).unwrap();
        let at = |below: &str| format!("{}/{below}", posix(&root));
        assert_eq!(
            written["compilerOptions"],
            serde_json::json!({
                "paths": { "@lib/*": [at("src/lib/*")], "*": [at("*")] },
                "strict": false
            })
        );

        // The edit, made by a later run, leaves the compiler the same.
        assert_eq!(prepare_with(&root, true).edits.len(), 4);
        let after = std::fs::read_to_string(effective_file(&root)).unwrap();
        let after: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(
            after["compilerOptions"]["paths"]["@lib/*"],
            written["compilerOptions"]["paths"]["@lib/*"]
        );
    }

    /// A chain that does not read gives the compiler the scene's own file;
    /// once the creator has repaired it, the next build and the next check
    /// get the effective configuration.
    #[test]
    fn a_repaired_chain_moves_the_compiler_to_the_effective_configuration() {
        let own = "{ \"extends\": \"./base.json\", \"include\": [\"src\"] }";
        let (_dir, root) = scene(own);
        for _ in 0..2 {
            assert_eq!(prepare_with(&root, true).config, root.join(FILE));
            assert_eq!(config_file(&root), root.join(FILE));
        }
        assert!(not_effective(&root).unwrap().contains("is not read"));
        let base = "{ \"compilerOptions\": { \"moduleResolution\": \"node\" } }";
        std::fs::write(root.join("base.json"), base).unwrap();
        assert_eq!(prepare_with(&root, true).config, effective_file(&root));
        assert_eq!(config_file(&root), effective_file(&root));
        assert_eq!(not_effective(&root), None);
        assert_eq!(names(&root), [".dcl-cache", "base.json", FILE]);
        std::fs::remove_file(root.join("base.json")).unwrap();
        assert_eq!(config_file(&root), root.join(FILE), "and back");
    }

    #[cfg(unix)]
    fn set_mode(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    /// Whether a mode stops this user from writing. It does not stop a
    /// superuser: a test of a refusal then has nothing to assert, and says
    /// so in its output.
    #[cfg(unix)]
    #[allow(clippy::print_stderr, reason = "a test says what it did not assert")]
    fn modes_stop_this_user() -> bool {
        let dir = tempfile::tempdir().unwrap();
        set_mode(dir.path(), 0o555);
        let stopped = std::fs::write(dir.path().join("probe"), "").is_err();
        set_mode(dir.path(), 0o755);
        if !stopped {
            eprintln!("skipping: this user writes where the mode forbids it");
        }
        stopped
    }

    /// A file or a folder that this user cannot write: nothing is written,
    /// nothing is left beside the file, and the reason is kept for the
    /// person who asks. Once it can be written, the next run corrects it.
    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_written_is_left_with_the_reason() {
        if !modes_stop_this_user() {
            return;
        }
        for folder in [false, true] {
            let (_dir, root) = scene(OLD);
            let file = root.join(FILE);
            let (locked, read_only, writable) = match folder {
                true => (root.clone(), 0o555, 0o755),
                false => (file.clone(), 0o444, 0o644),
            };
            set_mode(&locked, read_only);
            let outcome = correct(&root);
            assert_eq!(outcome.edits, []);
            let reason = outcome.not_written.expect("a reason");
            assert_eq!(
                reason, "Permission denied",
                "the cause, without the system's code"
            );
            assert_eq!(std::fs::read_to_string(&file).unwrap(), OLD);
            assert_eq!(names(&root), [FILE], "read-only folder: {folder}");
            // The build does not wait for the edit: the compiler gets the
            // configuration the edit would give.
            if !folder {
                let prepared = prepare_with(&root, true);
                assert_eq!(prepared.not_written.as_deref(), Some("Permission denied"));
                assert_eq!(prepared.config, effective_file(&root));
                let options = &effective(&root).unwrap().config["compilerOptions"];
                assert_eq!(*options, serde_json::json!({ "strict": true }));
                assert_eq!(names(&root), [".dcl-cache", FILE]);
                assert_eq!(
                    names(&root.join(".dcl-cache")),
                    [".gitignore", "tsconfig.json"],
                    "no marker of the refusal is kept"
                );
            }

            set_mode(&locked, writable);
            assert_eq!(correct(&root).edits.len(), 1);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), NEW);
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_mode_of_the_file_is_kept() {
        for kept in [0o600, 0o664, 0o640] {
            let (_dir, root) = scene(OLD);
            set_mode(&root.join(FILE), kept);
            assert_eq!(correct(&root).edits.len(), 1);
            assert_eq!(mode(&root.join(FILE)), kept);
        }
    }

    /// A tsconfig.json that is a link to a file outside the scene's folder,
    /// and a scene that is itself below a node_modules folder: not the
    /// scene's own file, never written.
    #[cfg(unix)]
    #[test]
    fn a_file_that_is_not_the_scenes_own_is_never_written() {
        let outside = tempfile::tempdir().unwrap();
        let shared = outside.path().join("shared.json");
        std::fs::write(&shared, OLD).unwrap();
        let (_dir, root) = scene("");
        std::fs::remove_file(root.join(FILE)).unwrap();
        std::os::unix::fs::symlink(&shared, root.join(FILE)).unwrap();
        let outcome = correct(&root);
        assert_eq!(outcome.edits, []);
        assert_eq!(outcome.not_written.as_deref(), Some(NOT_OWN));
        assert_eq!(std::fs::read_to_string(&shared).unwrap(), OLD);
        assert!(root.join(FILE).is_symlink());

        let (_dir, above) = scene("");
        let packaged = above.join("node_modules/scene");
        std::fs::create_dir_all(&packaged).unwrap();
        std::fs::write(packaged.join(FILE), OLD).unwrap();
        assert_eq!(correct(&packaged).not_written.as_deref(), Some(NOT_OWN));
        assert_eq!(std::fs::read_to_string(packaged.join(FILE)).unwrap(), OLD);
    }

    /// A scene's repository may ship `.dcl-cache` as a link, and a link
    /// under a name a temporary file could be given: nothing is written
    /// through either. With the folder a link, the compiler reads the scene's
    /// own file, as when the folder cannot be written.
    #[cfg(unix)]
    #[test]
    fn a_link_shipped_with_the_scene_is_never_written_through() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        let outside = outside.path();
        let listed = || std::fs::read_dir(outside).unwrap().count();
        let (_dir, root) = scene(OLD);
        std::fs::set_permissions(
            root.join(FILE),
            std::os::unix::fs::PermissionsExt::from_mode(0o444),
        )
        .unwrap();
        let read_only = std::fs::File::options()
            .write(true)
            .open(root.join(FILE))
            .is_err();
        symlink(outside, root.join(".dcl-cache")).unwrap();
        let prepared = prepare_with(&root, true);
        assert_eq!(prepared.config, root.join(FILE));
        assert_eq!(prepared.not_written.is_some(), read_only);
        let why = not_effective(&root).unwrap();
        assert!(
            why.contains(".dcl-cache is not a folder of the scene"),
            "{why}"
        );
        assert_eq!(listed(), 0, "nothing is written past the link");

        // A name that can be told in advance, the file's with the id of the
        // process: a link under it is left alone, and so is its target.
        let (_dir, root) = scene(OLD);
        let kept = outside.join("kept");
        std::fs::write(&kept, "kept").unwrap();
        let id = std::process::id();
        std::fs::create_dir(root.join(".dcl-cache")).unwrap();
        symlink(&kept, root.join(format!(".tsconfig.json.{id}.tmp"))).unwrap();
        symlink(
            &kept,
            root.join(format!(".dcl-cache/tsconfig.json.{id}.tmp")),
        )
        .unwrap();
        symlink(&kept, effective_file(&root)).unwrap();
        std::fs::write(
            root.join(FILE),
            "{ \"compilerOptions\": { \"baseUrl\": \".\", \"moduleResolution\": \"node\" } }",
        )
        .unwrap();
        let prepared = prepare_with(&root, true);
        assert_eq!(prepared.edits.len(), 1, "{prepared:?}");
        assert_eq!(prepared.config, effective_file(&root));
        assert!(
            !effective_file(&root).is_symlink(),
            "the file took its place"
        );
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), "kept");
        assert_eq!(listed(), 1);
    }

    /// Each of the two files of a level extends the two of the next one:
    /// 2^30 ways lead to the last level, and each file is read once. The
    /// later file of a list overrides the earlier one with all it extends.
    #[test]
    fn a_file_that_many_files_extend_is_read_once_and_counts_where_it_is_met_last() {
        let (_dir, root) = scene(
            "{ \"extends\": [\"./chain/a0.json\", \"./chain/b0.json\"], \"compilerOptions\": { \
             \"strict\": true } }",
        );
        std::fs::create_dir(root.join("chain")).unwrap();
        let levels = 30;
        for level in 0..levels {
            let next = match level + 1 < levels {
                true => format!(
                    "\"extends\": [\"./a{0}.json\", \"./b{0}.json\"], ",
                    level + 1
                ),
                false => String::new(),
            };
            let a =
                format!("{{ {next}\"compilerOptions\": {{ \"jsxImportSource\": \"a{level}\" }} }}");
            let b = format!("{{ {next}\"compilerOptions\": {{ \"types\": [\"b{level}\"] }} }}");
            std::fs::write(root.join(format!("chain/a{level}.json")), a).unwrap();
            std::fs::write(root.join(format!("chain/b{level}.json")), b).unwrap();
        }
        let (chain, readings) = counted(|| chain(&root));
        assert!(chain.complete);
        assert_eq!(chain.files.len(), 2 * levels + 1);
        assert_eq!(readings, 2 * levels + 1, "each file once");
        // Every b is over every a, and the last a that a b extends is the
        // nearest file that sets `jsxImportSource`: as `tsc --showConfig`
        // shows for these files.
        let effective = effective(&root).unwrap();
        assert_eq!(
            effective.config["compilerOptions"],
            serde_json::json!({ "jsxImportSource": "a29", "types": ["b0"], "strict": true })
        );
        let (file, _) = setting(&chain.files, "jsxImportSource").unwrap();
        assert_eq!(file, root.join("chain/a29.json"));
    }

    /// A chain of more files than are read, and a file that extends itself
    /// through another: the compiler reads the scene's own file.
    #[test]
    fn a_chain_past_the_most_files_and_a_circle_are_left_to_the_compiler() {
        let (_dir, root) = scene("{ \"extends\": \"./chain/0.json\" }");
        std::fs::create_dir(root.join("chain")).unwrap();
        for link in 0..=CHAIN_FILES {
            let text = match link < CHAIN_FILES {
                true => format!("{{ \"extends\": \"./{}.json\" }}", link + 1),
                false => "{}".to_string(),
            };
            std::fs::write(root.join(format!("chain/{link}.json")), text).unwrap();
        }
        assert!(!chain(&root).complete);
        assert!(effective(&root).is_none());
        assert_eq!(config_file(&root), root.join(FILE));
        // tsconfig.json, 0.json and the last 126 files of the chain.
        let skip = format!("{{ \"extends\": \"./{}.json\" }}", CHAIN_FILES + 1 - 126);
        std::fs::write(root.join("chain/0.json"), skip).unwrap();
        let read = chain(&root);
        assert!(read.complete);
        assert_eq!(read.files.len(), CHAIN_FILES);

        std::fs::write(
            root.join(format!("chain/{CHAIN_FILES}.json")),
            "{ \"extends\": \"./0.json\" }",
        )
        .unwrap();
        assert!(!chain(&root).complete, "a circle");
    }

    /// Before the package of an extended file is installed, that file may
    /// set `baseUrl` or `paths`: the two stay, and the edits that do not
    /// depend on it are made.
    #[test]
    fn base_url_and_paths_stay_while_a_file_the_scene_extends_is_not_installed() {
        let old = "{\n  \"extends\": \"@dcl/sdk/types/tsconfig.ecs7.json\",\n  \"compilerOptions\": \
                   {\n    \"baseUrl\": \".\",\n    \"downlevelIteration\": true,\n    \"paths\": { \
                   \"@lib/*\": [\"src/lib/*\"] }\n  }\n}\n";
        let (_dir, root) = scene(old);
        let first = correct(&root);
        assert_eq!(first.edits.len(), 1, "{first:?}");
        assert_eq!(first.edits[0].from, "\"downlevelIteration\": true");
        assert_eq!(
            std::fs::read_to_string(root.join(FILE)).unwrap(),
            old.replace("    \"downlevelIteration\": true,\n", "")
        );
        assert_eq!(correct(&root), Outcome::default());

        let sdk = root.join("node_modules/@dcl/sdk/types");
        std::fs::create_dir_all(&sdk).unwrap();
        std::fs::write(
            sdk.join("tsconfig.ecs7.json"),
            "{ \"compilerOptions\": { \"module\": \"esnext\", \"strict\": true } }",
        )
        .unwrap();
        let edits = correct(&root).edits;
        let edits: Vec<(&str, &str)> = edits.iter().map(|e| (&*e.from, &*e.to)).collect();
        assert_eq!(
            edits,
            [
                ("\"baseUrl\": \".\"", ""),
                ("\"src/lib/*\"", "\"./src/lib/*\""),
                ("", "\"*\": [\"./*\"]")
            ]
        );
    }

    #[test]
    fn an_edit_is_said_on_one_line_with_its_old_and_new_text() {
        let edit = |from: &str, to: &str, into| Edit {
            file: FILE.to_string(),
            from: from.to_string(),
            to: to.to_string(),
            name: None,
            into,
        };
        assert_eq!(
            line(&edit("\"baseUrl\": \".\"", "", None)),
            "tsconfig.json: removed \"baseUrl\": \".\""
        );
        assert_eq!(
            line(&edit("\"lib/*\"", "\"./src/lib/*\"", None)),
            "tsconfig.json: changed \"lib/*\" to \"./src/lib/*\""
        );
        assert_eq!(
            line(&edit("", "\"*\": [\"./src/*\"]", Some("paths"))),
            "tsconfig.json: added \"*\": [\"./src/*\"] to \"paths\""
        );
        assert_eq!(
            line(&edit("", "\"resolvePackageJsonExports\": false", None)),
            "tsconfig.json: added \"resolvePackageJsonExports\": false"
        );
        assert_eq!(
            line(&edit("\"paths\":\r\n\t{\n  \"a\": [\"b\"] }", "", None)),
            "tsconfig.json: removed \"paths\": { \"a\": [\"b\"] }",
            "a value on several lines is said on one"
        );
    }

    /// The one line of a corrected file, as sdk-commands words it.
    #[test]
    fn a_changed_file_is_said_in_one_line_that_names_each_edit() {
        let said = |tsconfig: &str| {
            let (_dir, root) = scene(tsconfig);
            updated_line(&correct(&root).edits)
        };
        assert_eq!(
            said(
                "{ \"compilerOptions\": { \"baseUrl\": \".\", \"paths\": { \"@dcl/asset-packs/*\": \
                 [\"node_modules/@dcl/asset-packs/*\"] } } }"
            ),
            "tsconfig.json: updated for TypeScript 7 (removed baseUrl; \
             \"node_modules/@dcl/asset-packs/*\" is now \"./node_modules/@dcl/asset-packs/*\"; added \
             \"*\": [\"./*\"] to paths)"
        );
        assert_eq!(
            said(
                "{ \"compilerOptions\": { \"module\": \"esnext\", \"baseUrl\": \"./src\", \
                 \"moduleResolution\": \"node\", \"paths\": { \"@lib/*\": [\"lib/*\"] } } }"
            ),
            "tsconfig.json: updated for TypeScript 7 (removed baseUrl; moduleResolution is now \
             \"bundler\"; added \"resolvePackageJsonExports\": false; added \
             \"resolvePackageJsonImports\": false; \"lib/*\" is now \"./src/lib/*\"; added \"*\": \
             [\"./src/*\"] to paths)"
        );
        assert_eq!(
            said("{ \"compilerOptions\": { \"baseUrl\": \"src\" } }"),
            "tsconfig.json: updated for TypeScript 7 (replaced baseUrl with \"paths\": { \"*\": \
             [\"./src/*\"] })"
        );
        assert_eq!(
            not_updated_line("Permission denied"),
            "tsconfig.json: not updated for TypeScript 7, the build goes on without the edit \
             (Permission denied)"
        );
    }

    /// Whatever a file holds, it is read the same number of times: comments
    /// and strings that do not end, and comments without number after the
    /// last setting. The count at a hundred times the size is the count.
    #[test]
    fn a_file_of_any_content_is_read_as_many_times_as_a_small_one() {
        let fill = |unit: &str, bytes: usize| unit.repeat(bytes / unit.len());
        for unit in ["/* ", "\"\\", "\"", "/", "[", "{\"a\":"] {
            let readings = [3_000, 300_000].map(|bytes| {
                let (_dir, root) = scene(&fill(unit, bytes));
                let (outcome, readings) = counted(|| (correct(&root), effective(&root).is_none()));
                assert_eq!(outcome, (Outcome::default(), true), "{unit}");
                readings
            });
            assert_eq!(readings[0], readings[1], "{unit}");
        }

        let readings = [3_000, 300_000].map(|bytes| {
            let old = format!(
                "{{\n  \"compilerOptions\": {{\n    \"module\": \"esnext\",\n    \
                 \"moduleResolution\": \"node\" {}\n  }}\n}}\n",
                fill("/**/", bytes)
            );
            let (_dir, root) = scene(&old);
            let (outcome, readings) = counted(|| correct(&root));
            assert_eq!(outcome.edits.len(), 3);
            let new = std::fs::read_to_string(root.join(FILE)).unwrap();
            let end = "/**/\n    \"resolvePackageJsonExports\": false,\n    \
                       \"resolvePackageJsonImports\": false\n  }\n}\n";
            assert!(new.ends_with(end), "{}", &new[new.len() - 120..]);
            readings
        });
        assert_eq!(readings[0], readings[1]);
    }

    /// A file with thousands of `paths` targets, of options, or of members
    /// that give one setting, is read as many times as one with a few.
    #[test]
    fn a_file_with_many_targets_or_options_is_corrected_in_as_many_readings_as_a_small_one() {
        let list = |many: usize, item: &dyn Fn(usize) -> String| {
            let all: Vec<String> = (0..many).map(item).collect();
            all.join(", ")
        };
        let readings = [8, 8000].map(|many| {
            let old = format!(
                "{{ \"compilerOptions\": {{ \"baseUrl\": \"src\", \"paths\": {{ \"a/*\": [{}] }}, {}, {} }} }}",
                list(many, &|at| format!("\"lib{at}/*\"")),
                list(many, &|at| format!("\"option{at}\": true")),
                list(many, &|_| "\"downlevelIteration\": true".to_string()),
            );
            let (_dir, root) = scene(&old);
            let (edits, readings) = counted(|| correct(&root).edits);
            // baseUrl, each member of downlevelIteration, each target, "*".
            assert_eq!(edits.len(), 2 * many + 2);
            assert_eq!(edits[0].name, Some("baseUrl"));
            assert_eq!(edits[many].name, Some("downlevelIteration"));
            let target = &edits[2 * many];
            let to = format!("\"./src/lib{}/*\"", many - 1);
            assert_eq!((&target.from[..4], &target.to), ("\"lib", &to));
            assert_eq!(edits[2 * many + 1].to, "\"*\": [\"./src/*\"]");
            let effective = effective(&root).unwrap();
            let options = effective.config["compilerOptions"].as_object().unwrap();
            assert_eq!(options.len(), many + 2, "the options, paths and strict");
            assert_eq!(correct(&root), Outcome::default());
            readings
        });
        assert_eq!(readings[0], readings[1]);
    }

    /// A `baseUrl` of the scene's own always leaves `"*"` in `paths`, with
    /// the folder it named, whatever that folder is and whatever the scene's
    /// sources import: no source file is read.
    #[test]
    fn a_base_url_that_goes_always_leaves_the_star_entry() {
        for (base, star) in [
            (".", "./*"),
            ("src", "./src/*"),
            ("./src/", "./src/*"),
            ("${configDir}/src", "./src/*"),
            ("node_modules", "./node_modules/*"),
            ("..", "../*"),
        ] {
            let old = format!(
                "{{ \"compilerOptions\": {{ \"strict\": true, \"baseUrl\": \"{base}\" }} }}"
            );
            let (_dir, root) = scene(&old);
            let edits = correct(&root).edits;
            assert_eq!(edits.len(), 1, "{base}: {edits:?}");
            let new = format!(
                "{{ \"compilerOptions\": {{ \"strict\": true, \"paths\": {{ \"*\": [\"{star}\"] }} }} }}"
            );
            assert_eq!(std::fs::read_to_string(root.join(FILE)).unwrap(), new);
            assert_eq!(correct(&root), Outcome::default(), "{base}");
            assert_eq!(names(&root), [FILE], "{base}");
        }

        // With `paths` of the scene's own: the entry is added after the
        // others, and one that is there is kept, its targets rewritten.
        let with = |paths: &str| {
            let old = format!(
                "{{ \"compilerOptions\": {{ \"strict\": true, \"baseUrl\": \"src\", \"paths\": {paths} }} }}"
            );
            let (_dir, root) = scene(&old);
            let said = updated_line(&correct(&root).edits);
            (std::fs::read_to_string(root.join(FILE)).unwrap(), said)
        };
        let (new, said) = with("{ \"@lib/*\": [\"lib/*\"] }");
        assert_eq!(
            new,
            "{ \"compilerOptions\": { \"strict\": true, \"paths\": { \"@lib/*\": [\"./src/lib/*\"], \
             \"*\": [\"./src/*\"] } } }"
        );
        assert_eq!(
            said,
            "tsconfig.json: updated for TypeScript 7 (removed baseUrl; \"lib/*\" is now \
             \"./src/lib/*\"; added \"*\": [\"./src/*\"] to paths)"
        );
        let (new, said) = with("{ \"*\": [\"vendor/*\", \"./other/*\"], \"@lib/*\": [\"lib/*\"] }");
        assert_eq!(
            new,
            "{ \"compilerOptions\": { \"strict\": true, \"paths\": { \"*\": [\"./src/vendor/*\", \
             \"./src/other/*\"], \"@lib/*\": [\"./src/lib/*\"] } } }"
        );
        assert!(!said.contains("added"), "{said}");
        let (new, _) = with("{}");
        assert_eq!(
            new,
            "{ \"compilerOptions\": { \"strict\": true, \"paths\": { \"*\": [\"./src/*\"] } } }"
        );
    }

    /// The file after its correction, and what each edit wrote.
    fn corrected(tsconfig: &str) -> (String, Vec<String>) {
        let (_dir, root) = scene(tsconfig);
        let edits = correct(&root).edits;
        let to = edits.into_iter().map(|edit| edit.to).collect();
        (std::fs::read_to_string(root.join(FILE)).unwrap(), to)
    }

    /// A `paths` that the file clears beside its own `baseUrl` gets the
    /// entry in the place of null, and a `baseUrl` that starts at a root
    /// gives targets from that root, with `/`: the cases of
    /// `@dcl/sdk-commands`.
    #[test]
    fn a_cleared_paths_gets_the_entry_and_a_rooted_base_url_gives_rooted_targets() {
        let after = |options: &str| {
            corrected(&format!(
                "{{ \"compilerOptions\": {{ \"strict\": true, {options} }} }}"
            ))
        };
        let (new, to) = after(r#""baseUrl": "src", "paths": null"#);
        assert_eq!(
            new,
            r#"{ "compilerOptions": { "strict": true, "paths": { "*": ["./src/*"] } } }"#
        );
        assert_eq!(to, ["", r#""paths": { "*": ["./src/*"] }"#]);

        let (_, to) = after(r#""baseUrl": "/opt/lib""#);
        assert_eq!(to, [r#""paths": { "*": ["/opt/lib/*"] }"#]);
        let (_, to) = after(
            r#""baseUrl": "/opt/lib/../kit/", "paths": { "a/*": ["a/*", "./b/../c/*"], "*": ["all/*"] }"#,
        );
        let targets = [
            "",
            r#""/opt/kit/a/*""#,
            r#""/opt/kit/c/*""#,
            r#""/opt/kit/all/*""#,
        ];
        assert_eq!(to, targets);
        let (_, to) = after(r#""baseUrl": "\\opt\\lib", "paths": { "a/*": ["a\\*"] }"#);
        assert_eq!(to, ["", r#""/opt/lib/a/*""#, r#""*": ["/opt/lib/*"]"#]);
        // A target that starts at a root, with either slash, names its
        // folder by itself: it stays as it is.
        let (_, to) =
            after(r#""baseUrl": "src", "paths": { "a/*": ["\\lib\\*", "/lib/*", "b/*"] }"#);
        assert_eq!(to, ["", r#""./src/b/*""#, r#""*": ["./src/*"]"#]);
        assert_eq!(rooted_target("//host/share/", "../../x/./y"), "//x/y");
        assert_eq!(rooted_target("C:\\lib", "a\\*"), "C:/lib/a/*");
    }

    /// A `moduleResolution` or a `module` that is not a string is the
    /// compiler's to report: no edit, and no `bundler` in its place.
    #[test]
    fn a_module_resolution_or_a_module_that_is_not_a_string_is_left_to_the_compiler() {
        for options in [
            r#""moduleResolution": ["node"], "module": "esnext""#,
            r#""moduleResolution": "node", "module": ["esnext"]"#,
            r#""moduleResolution": { "node": true }, "module": "esnext""#,
        ] {
            let old = format!("{{ \"compilerOptions\": {{ \"strict\": true, {options} }} }}");
            let (new, to) = corrected(&old);
            assert_eq!((new, to), (old, Vec::new()), "{options}");
        }
        let (_dir, root) =
            scene(r#"{ "compilerOptions": { "moduleResolution": ["node"], "strict": true } }"#);
        assert_eq!(config_file(&root), root.join(FILE));
        assert_eq!(
            effective(&root).unwrap().config["compilerOptions"],
            serde_json::json!({ "moduleResolution": ["node"], "strict": true })
        );
    }

    /// A member is added after the comments that end the last member's
    /// line, and before a comment that goes on in the next line or that a
    /// brace follows: the cases of `@dcl/sdk-commands`.
    #[test]
    fn a_member_is_added_after_the_comments_that_end_a_line_and_before_any_other() {
        let options = |line: &str| {
            format!(
                "{{\n  \"compilerOptions\": {{\n    \"moduleResolution\": \"node\",\n{line}\n  }}\n}}\n"
            )
        };
        let bundler = |text: String| text.replace("\"node\"", "\"bundler\"");
        let added =
            "    \"resolvePackageJsonExports\": false,\n    \"resolvePackageJsonImports\": false";
        let module = "    \"module\": \"esnext\"";
        for rest in [
            "",
            " // why",
            " /* a */",
            " /* a */ /* b */ // c",
            " /* a // b */",
            " /**/ //",
        ] {
            let (new, _) = corrected(&options(&format!("{module}{rest}")));
            assert_eq!(
                new,
                bundler(options(&format!("{module},{rest}\n{added}"))),
                "{rest}"
            );
            let (new, _) = corrected(&options(&format!("{module},{rest}")));
            assert_eq!(
                new,
                bundler(options(&format!("{module},{rest}\n{added},"))),
                "{rest}"
            );
        }
        for rest in [" /* a", " /* a */ /* b"] {
            let (new, _) = corrected(&options(&format!("{module},{rest}\n    */")));
            let expected = options(&format!("{module},\n{added},{rest}\n    */"));
            assert_eq!(new, bundler(expected), "{rest}");
        }
        let braced = |members: &str| {
            format!(
                "{{\n  \"compilerOptions\": {{\n    \"moduleResolution\": \"bundler\",\n{members} /* a */ }}, /* b */\n}}\n"
            )
        };
        let (new, _) = corrected(&braced(module).replace("\"bundler\"", "\"node\""));
        assert_eq!(new, braced(&format!("{module},\n{added}")));
    }

    /// A result whose settings are not the ones the steps mean does not
    /// hold, and is not written: a member in the object beside the one it is
    /// for, or in the root, a value that changed, a member that is gone.
    #[test]
    fn a_result_whose_settings_are_not_the_ones_the_steps_mean_does_not_hold() {
        let original = r#"{ "compilerOptions": { "baseUrl": ".", "paths": { "a": ["a"], "a": ["b"] } }, "include": [] }"#;
        let steps = [
            Step::Remove("baseUrl"),
            Step::Target(0, Some(0), "\"./a\"".to_string()),
            Step::Target(1, Some(0), "\"./b\"".to_string()),
            Step::Path("\"*\": [\"./*\"]".to_string()),
        ];
        let held = r#"{ "compilerOptions": { "paths": { "a": ["./a"], "a": ["./b"], "*": ["./*"] } }, "include": [] }"#;
        assert!(steps_hold(original, held, &steps));
        let commented = held.replace("\"include\": []", "/* kept */ \"include\": [],");
        assert!(steps_hold(original, &commented, &steps));
        let wrong = [
            (
                "the entry beside paths",
                r#"{ "compilerOptions": { "paths": { "a": ["./a"], "a": ["./b"] }, "*": ["./*"] }, "include": [] }"#.to_string(),
            ),
            (
                "the entry in the root",
                r#"{ "compilerOptions": { "paths": { "a": ["./a"], "a": ["./b"] } }, "*": ["./*"], "include": [] }"#.to_string(),
            ),
            ("a setting that stays", held.replace("\"paths\"", "\"baseUrl\": \".\", \"paths\"")),
            ("another value", held.replace("\"./b\"", "\"./c\"")),
            ("a member less", held.replace(", \"include\": []", "")),
            ("not JSON", held[..held.len() - 1].to_string()),
        ];
        for (name, text) in wrong {
            assert!(!steps_hold(original, &text, &steps), "{name}");
        }
        // The two settings beside `bundler` in the root, where an edit that
        // reads a brace as a part of a comment puts them.
        let node = "{ \"compilerOptions\": { \"moduleResolution\": \"node\", \"module\": \"esnext\" /* a */ }, /* b */\n}";
        let set = [
            Step::Set("moduleResolution", "\"bundler\"".to_string()),
            Step::Set("resolvePackageJsonExports", "false".to_string()),
        ];
        let root = node.replace("\"node\"", "\"bundler\"");
        let root = root.replace("\n}", "\n\"resolvePackageJsonExports\": false\n}");
        assert!(!steps_hold(node, &root, &set));
        let (new, _) = corrected(node);
        let both = "\"esnext\", \"resolvePackageJsonExports\": false, \"resolvePackageJsonImports\": false";
        let expected = node.replace("\"node\"", "\"bundler\"");
        assert_eq!(new, expected.replace("\"esnext\"", both));
    }

    /// As many `extends` values as files are looked up, whether they name a
    /// file, one that was read, or none: a chain with more is left to the
    /// compiler.
    #[test]
    fn as_many_extends_values_as_files_are_looked_up() {
        let values = |count: usize| {
            let all = vec!["\"./base.json\""; count].join(", ");
            format!("{{ \"extends\": [{all}] }}")
        };
        let (_dir, root) = scene(&values(CHAIN_FILES));
        let base = "{ \"compilerOptions\": { \"strict\": true } }";
        std::fs::write(root.join("base.json"), base).unwrap();
        let read = chain(&root);
        assert!(read.complete);
        assert_eq!(read.files.len(), 2);
        std::fs::write(root.join(FILE), values(CHAIN_FILES + 1)).unwrap();
        assert!(!chain(&root).complete);
        assert!(effective(&root).is_none());
    }

    /// A scene that is reached through a link gets its configuration in its
    /// own folder, and its edit through the link: the case of
    /// `@dcl/sdk-commands`.
    #[cfg(unix)]
    #[test]
    fn a_scene_reached_through_a_link_gets_its_configuration_and_its_edit() {
        let own =
            r#"{ "compilerOptions": { "baseUrl": ".", "strict": true }, "include": ["src"] }"#;
        let (dir, root) = scene(own);
        let link = dir.path().join("link");
        let real = root.join("scene");
        std::fs::create_dir(&real).unwrap();
        std::fs::rename(root.join(FILE), real.join(FILE)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let prepared = prepare_with(&link, false);
        assert_eq!(prepared.config, effective_file(&link));
        assert!(effective_file(&real).is_file());
        assert_eq!(std::fs::read_to_string(real.join(FILE)).unwrap(), own);

        let prepared = prepare_with(&link, true);
        assert_eq!((prepared.edits.len(), prepared.not_written), (1, None));
        assert_eq!(
            std::fs::read_to_string(real.join(FILE)).unwrap(),
            r#"{ "compilerOptions": { "paths": { "*": ["./*"] }, "strict": true }, "include": ["src"] }"#
        );
        assert!(link.is_symlink());
    }

    /// A pipe nobody writes to in the place of a file of the chain is not
    /// opened: the chain is not complete, and the reader comes back.
    #[cfg(unix)]
    #[test]
    fn a_file_of_the_chain_that_is_a_pipe_is_not_opened() {
        let (dir, root) = scene("{ \"extends\": \"./pipe.json\" }");
        let made = std::process::Command::new("mkfifo")
            .arg(root.join("pipe.json"))
            .status();
        assert!(made.is_ok_and(|status| status.success()));
        let (done, read) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(chain(&root).complete));
        let complete = read.recv_timeout(std::time::Duration::from_secs(20));
        assert_eq!(complete, Ok(false), "the pipe is not read");
        drop(dir);
    }

    /// A setting the file gives twice: every member of that name goes, the
    /// last one first, each with an edit of its own; in the place of the
    /// last `baseUrl` of a file without `paths`, the `paths` that stands in.
    #[test]
    fn a_setting_given_twice_loses_every_member() {
        let old = "{\n  \"compilerOptions\": {\n    \"baseUrl\": \"src\",\n    \
                   \"downlevelIteration\": false,\n    \"paths\": { \"@lib/*\": [\"lib/*\"] },\n    \
                   \"baseUrl\": \".\",\n    \"downlevelIteration\": true\n  }\n}\n";
        let (_dir, root) = scene(old);
        let edits = correct(&root).edits;
        // The line says a setting that went more than once one time.
        assert_eq!(
            updated_line(&edits),
            "tsconfig.json: updated for TypeScript 7 (removed baseUrl (2 times); removed \
             downlevelIteration (2 times); \"lib/*\" is now \"./lib/*\"; added \"*\": [\"./*\"] to \
             paths)"
        );
        let edits: Vec<(&str, &str)> = edits.iter().map(|e| (&*e.from, &*e.to)).collect();
        assert_eq!(
            edits,
            [
                ("\"baseUrl\": \".\"", ""),
                ("\"baseUrl\": \"src\"", ""),
                ("\"downlevelIteration\": true", ""),
                ("\"downlevelIteration\": false", ""),
                ("\"lib/*\"", "\"./lib/*\""),
                ("", "\"*\": [\"./*\"]"),
            ]
        );
        assert_eq!(
            std::fs::read_to_string(root.join(FILE)).unwrap(),
            "{\n  \"compilerOptions\": {\n    \"paths\": { \"@lib/*\": [\"./lib/*\"], \"*\": \
             [\"./*\"] }\n  }\n}\n"
        );
        assert_eq!(correct(&root), Outcome::default());

        let (_dir, root) = scene(
            "{ \"compilerOptions\": { \"baseUrl\": \"lib\", \"strict\": true, \"baseUrl\": \"src\" } }",
        );
        let said = updated_line(&correct(&root).edits);
        assert_eq!(
            said,
            "tsconfig.json: updated for TypeScript 7 (replaced baseUrl with \"paths\": { \"*\": \
             [\"./src/*\"] }; removed baseUrl)"
        );
        assert_eq!(
            std::fs::read_to_string(root.join(FILE)).unwrap(),
            "{ \"compilerOptions\": { \"strict\": true, \"paths\": { \"*\": [\"./src/*\"] } } }"
        );
        assert_eq!(correct(&root), Outcome::default());
    }

    /// The text of a file is written once for a setting that goes, whatever
    /// the number of members that give it: the bytes written are those of
    /// the result ([`WRITTEN`]).
    #[test]
    fn a_setting_given_many_times_goes_in_one_writing_of_the_text() {
        for many in [3, 30_000] {
            let old = format!(
                "{{ \"compilerOptions\": {{\n{}\n\"strict\": true }} }}",
                "\"downlevelIteration\": true, ".repeat(many)
            );
            let before = WRITTEN.with(std::cell::Cell::get);
            let (new, was) = apply_to_each(&old, "downlevelIteration", None).unwrap();
            assert_eq!(new, "{ \"compilerOptions\": {\n\"strict\": true } }");
            assert_eq!(was.len(), many);
            let written = WRITTEN.with(std::cell::Cell::get) - before;
            assert_eq!(written, new.len(), "{many} members");
        }
    }

    /// The effective configuration that is there is read only when it is a
    /// plain file of the length of the text to write: a link is replaced
    /// without being followed, also one to a file that holds that text.
    #[cfg(unix)]
    #[test]
    fn the_effective_configuration_that_is_there_is_read_only_as_a_plain_file() {
        use std::os::unix::fs::symlink;
        let (_dir, root) = scene(OLD);
        let file = effective_file(&root);
        assert_eq!(config_file(&root), file);
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(holds(&file, &text));

        // A link to a file with that very text: not read, replaced.
        let outside = tempfile::tempdir().unwrap();
        let theirs = outside.path().join("theirs.json");
        std::fs::write(&theirs, &text).unwrap();
        std::fs::remove_file(&file).unwrap();
        symlink(&theirs, &file).unwrap();
        assert!(!holds(&file, &text), "a link is not the file");
        assert_eq!(config_file(&root), file);
        assert!(!file.is_symlink(), "the link is replaced");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), text);

        // A link to a file without end, a folder, and a file of another
        // length: each is replaced, and none is read to its end.
        std::fs::remove_file(&file).unwrap();
        symlink("/dev/zero", &file).unwrap();
        assert!(!holds(&file, &text));
        assert_eq!(config_file(&root), file);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        let longer = std::fs::File::options().write(true).open(&file).unwrap();
        longer.set_len(1 << 32).unwrap();
        drop(longer);
        assert!(!holds(&file, &text));
        assert_eq!(config_file(&root), file);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);

        // The text that is there is not written again.
        let written = std::fs::metadata(&file).unwrap().modified().unwrap();
        assert_eq!(config_file(&root), file);
        assert_eq!(
            std::fs::metadata(&file).unwrap().modified().unwrap(),
            written
        );
    }

    /// A tsconfig.json saved after it was read for its edits keeps what was
    /// saved: its bytes are compared just before the rename, the file is left
    /// when they differ, and the next run corrects what is there then.
    #[test]
    fn a_file_saved_while_its_edits_were_worked_out_is_left() {
        let (_dir, root) = scene(OLD);
        let file = root.join(FILE);
        let worked_out = correction(&root).unwrap();
        assert_eq!(worked_out.original, OLD);
        let saved = OLD.replace("\"strict\": true", "\"strict\": false");
        std::fs::write(&file, &saved).unwrap();
        assert_eq!(write(&file, &root, &worked_out), Err(SAVED.to_string()));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), saved);
        assert_eq!(names(&root), [FILE], "no temporary file is left");

        let outcome = correct(&root);
        assert_eq!(outcome.edits.len(), 1, "{outcome:?}");
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            NEW.replace("\"strict\": true", "\"strict\": false")
        );
        // A file that has the bytes it was read with is written.
        std::fs::write(&file, OLD).unwrap();
        let worked_out = correction(&root).unwrap();
        assert_eq!(write(&file, &root, &worked_out), Ok(file.clone()));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), NEW);
    }

    #[test]
    fn a_tsconfig_is_read_with_its_comments_and_trailing_commas() {
        let doc = parse(
            "\u{feff}// one\n{ /* two */ \"extends\": \"./a // not a comment\", \
             \"compilerOptions\": { \"paths\": { \"a,}\": [\"b\",], }, }, }\n",
        )
        .unwrap();
        assert_eq!(
            doc.get("extends").and_then(JsValue::as_str),
            Some("./a // not a comment")
        );
        let paths = doc.get("compilerOptions").and_then(|at| at.get("paths"));
        assert!(paths.and_then(|at| at.get("a,}")).is_some(), "{doc:?}");
        assert!(parse("{ \"a\": 1 /* open").is_none());
        assert!(parse("{ a: 1 }").is_none());
    }
}
