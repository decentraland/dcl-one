//! The TypeScript every scene is checked with: the one this CLI embeds
//! (typescript-release.lock), 7.x, the native compiler, which is the `lib/tsc`
//! of `@typescript/typescript-<os>-<arch>`. It is started directly: the
//! `typescript` package's `lib/tsc.js` only looks that binary up, and its
//! lookup goes on through every parent `node_modules` when the package is not
//! beside it. A scene's own `node_modules/typescript` is never run, whatever
//! its version: the check does not change with what a scene pins or installs.
//!
//! 7.x rejects tsconfig settings that older scenes carry: options and values
//! it removed (TS5102, TS5108), options an earlier line had already dropped
//! (TS5023), and `paths` targets that do not start with `./` (TS5090). The
//! ones scenes have, and every published `@dcl/sdk` sets in the file they
//! extend, never reach the compiler: a build corrects the scene's own
//! tsconfig.json and hands the compiler an effective configuration without
//! them ([`crate::tsconfig`]). For any other, [`config_steps`] turns the
//! report into the edit: the file, the setting and what to write. No step
//! asks for an edit the build makes itself, for a file under `node_modules`
//! to be edited, or for `extends` to be replaced.

use std::path::{Path, PathBuf};

use anyhow::Result;
use dcl_scene_authoring::jsjson::JsValue;

use crate::tsconfig::Config;

use crate::private_cache::{Entry, Tree};
use crate::ux::{TrySteps, UserError};

/// The embedded compiler, to run: the platform package, unpacked into the
/// user's own cache directory and verified there ([`crate::private_cache`]),
/// in a folder named by its version and content, so a user unpacks it once. A
/// build with no compiler for its platform is an error here, before anything
/// is unpacked or run.
pub fn locate() -> Result<PathBuf> {
    locate_in(None)
}

/// [`locate`], below `home` when that is given in place of the user's cache
/// directory.
fn locate_in(home: Option<&Path>) -> Result<PathBuf> {
    let package = platform_package(crate::init::TYPESCRIPT_PLATFORM_PACKAGE)?;
    let root = crate::private_cache::unpack(home, &TREE, reader(package))?;
    Ok(tsc_below(&root))
}

/// Where the compiler runs from once the system has refused to start `tsc`,
/// the one in the user's cache directory, with `denied`
/// ([`crate::private_cache::retry_in_temporary`]).
pub(crate) fn retry_in_temporary(tsc: &Path, denied: std::io::ErrorKind) -> Option<PathBuf> {
    let package = platform_package(crate::init::TYPESCRIPT_PLATFORM_PACKAGE).ok()?;
    let root = crate::private_cache::retry_in_temporary(&TREE, reader(package), tsc, denied)?;
    Some(tsc_below(&root))
}

const TREE: Tree = Tree {
    what: "the embedded TypeScript compiler",
    name: "typescript",
    key: crate::init::TYPESCRIPT_COMPILER_KEY,
    entries: crate::init::TYPESCRIPT_COMPILER_FILES,
    without: SKIP,
};

/// The compiler in a tree unpacked at `root`.
fn tsc_below(root: &Path) -> PathBuf {
    root.join("lib")
        .join(format!("tsc{}", std::env::consts::EXE_SUFFIX))
}

/// What reads a file of the compiler out of the vendored archive, where
/// `package` holds it.
fn reader(package: &'static str) -> impl FnMut(&Entry) -> Result<Vec<u8>> {
    let mut archive = None;
    move |entry: &Entry| -> Result<Vec<u8>> {
        use std::io::Read;
        let archive = match &mut archive {
            Some(open) => open,
            None => archive.insert(crate::init::open_vendored_archive()?),
        };
        let mut bytes = Vec::new();
        archive
            .by_name(&format!("node_modules/{package}/{}", entry.rel))?
            .read_to_end(&mut bytes)?;
        Ok(bytes)
    }
}

const SKIP: &str = "to build without type checking, pass --skip-type-check";

/// The package this build embeds the compiler in. typescript-release.lock
/// pins one for Linux (x64, arm64, arm), macOS (x64, arm64) and Windows (x64,
/// arm64); a build for another target has none.
fn platform_package(embedded: Option<&'static str>) -> Result<&'static str> {
    embedded.ok_or_else(|| {
        UserError::new(
            format!(
                "this dcl-scene-cli has no TypeScript compiler for {} {}",
                std::env::consts::OS,
                std::env::consts::ARCH
            ),
            TrySteps::one(SKIP).and(
                "to type check, use a dcl-scene-cli built for Linux (x64, arm64, arm), macOS or \
                 Windows (x64, arm64)",
            ),
        )
        .into()
    })
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// TS5102 `Option 'baseUrl' has been removed`, and TS5108, the same for
    /// one value: `Option 'moduleResolution=node10' has been removed`.
    Removed,
    /// TS5023 `Unknown compiler option 'suppressExcessPropertyErrors'`.
    Unknown,
    /// TS6046 `Argument for '--target' option must be: 'es6', …`.
    Argument,
    /// TS5090 `Non-relative paths are not allowed`: a bare `paths` target.
    Paths,
}

/// How tsc introduces the setting's name, between quotes, for each kind.
const MARKERS: [(&str, Kind); 4] = [
    ("error TS5102: Option '", Kind::Removed),
    ("error TS5108: Option '", Kind::Removed),
    ("error TS5023: Unknown compiler option '", Kind::Unknown),
    ("error TS6046: Argument for '--", Kind::Argument),
];

/// The tsconfig settings a report rejects, in its order: the kind, the option
/// as tsc names it and, for a removed value, that value (`node10`, `ES5`).
/// Pretty output colours "error" and " TS5102: " separately, so the report is
/// read without its colour codes.
fn rejected(report: &str) -> Vec<(Kind, String, Option<String>)> {
    let plain = crate::start::ansi::strip(report);
    let mut found = Vec::new();
    for line in plain.lines() {
        let named = MARKERS.iter().find_map(|(marker, kind)| {
            let name = line.split_once(marker)?.1.split('\'').next()?;
            Some(match name.split_once('=') {
                Some((option, value)) => (*kind, option.to_string(), Some(value.to_string())),
                None => (*kind, name.to_string(), None),
            })
        });
        let one = match named {
            Some(one) => one,
            None if line.contains("error TS5090:") => (Kind::Paths, "paths".to_string(), None),
            None => continue,
        };
        if !found.contains(&one) {
            found.push(one);
        }
    }
    found
}

/// Whether the error whose code starts `after` is one [`config_steps`] has a
/// step for: the codes of [`MARKERS`] and TS5090.
fn setting_code(after: &str) -> bool {
    let digits = after.split(|c: char| !c.is_ascii_digit()).next();
    matches!(digits, Some("5102" | "5108" | "5023" | "6046" | "5090"))
}

/// The scene's own tsconfig file, as a report names it from the scene's
/// folder.
const OWN_CONFIG: &str = "tsconfig.json";

/// Whether a line of a report is placed at the scene's own tsconfig.json:
/// `tsconfig.json(3,35): error …`, `tsconfig.json:3:35 - error …` when the
/// output is pretty, and `tsconfig.json: error …` ([`at_own_config`]).
fn at_config(line: &str) -> bool {
    let after = line.trim_start().strip_prefix(OWN_CONFIG);
    after.is_some_and(|after| after.starts_with(['(', ':']))
}

/// For each error of a report, whether it is one of a tsconfig setting: one
/// [`config_steps`] has a step for, or one placed at the scene's
/// tsconfig.json.
fn setting_errors(plain: &str) -> impl Iterator<Item = (bool, bool)> + '_ {
    plain.lines().flat_map(|line| {
        let placed = at_config(line);
        let errors = line.split("error TS").skip(1);
        errors.map(move |after| (setting_code(after), placed))
    })
}

/// Whether every error of a report is one of a tsconfig setting
/// ([`setting_errors`]): then there is no type error to fix, only the config.
pub fn config_only(report: &str) -> bool {
    let plain = crate::start::ansi::strip(report);
    let mut errors = setting_errors(&plain).map(|(known, placed)| known || placed);
    errors.next() == Some(true) && errors.all(|config| config)
}

/// The step for the errors placed at the scene's tsconfig.json that
/// [`config_steps`] has no step for, such as two settings that do not go
/// together: one line that says where the settings are changed.
pub fn other_config_step(report: &str) -> Option<String> {
    let plain = crate::start::ansi::strip(report);
    let other = setting_errors(&plain).any(|(known, placed)| placed && !known);
    other.then(|| {
        format!(
            "change the settings the errors above name in {OWN_CONFIG}: every build reads them \
             from that file and the files it extends"
        )
    })
}

/// The length of the place that starts `text`: `(3,35)`, `:3:35` or `:3`;
/// none when it starts with no place.
fn place_len(text: &str) -> usize {
    let digits = |text: &str| text.bytes().take_while(u8::is_ascii_digit).count();
    if let Some(inside) = text.strip_prefix('(') {
        let row = digits(inside);
        let column = inside[row..]
            .strip_prefix(',')
            .map(digits)
            .unwrap_or_default();
        let after = inside[row..].get(1 + column..).unwrap_or_default();
        return match row > 0 && column > 0 && after.starts_with(')') {
            true => row + column + 3,
            false => 0,
        };
    }
    let number = |text: &str| match text.strip_prefix(':').map(digits) {
        Some(length) if length > 0 => 1 + length,
        _ => 0,
    };
    match number(text) {
        0 => 0,
        row => row + number(&text[row..]),
    }
}

/// A character of a file name: a name between two of them is a part of a
/// longer one.
fn in_name(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '/' | '\\')
}

/// Whether `name`, at `at` of `text`, is a whole name: no character of a
/// name before it, and none after it, nor an extension. The test is the one
/// of `@dcl/sdk-commands` (`settingDiagnostic`).
fn whole(text: &str, at: usize, name: &str) -> bool {
    let before = text[..at].chars().next_back();
    let mut after = text[at + name.len()..].chars();
    let (next, then) = (after.next(), after.next());
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let extension = next == Some('.') && then.is_some_and(word);
    !before.is_some_and(|c| in_name(c) || c == '.') && !next.is_some_and(in_name) && !extension
}

/// `line`, without colours, with the scene's own file wherever it names the
/// written one as a whole name ([`whole`]), and without the place that
/// follows the name ([`place_len`]). `names` gives each form of the written
/// file with the same form of the scene's. None when the line does not name
/// the written file.
fn renamed(line: &str, names: &[(String, String)]) -> Option<String> {
    let mut out = String::with_capacity(line.len());
    let (mut at, mut found) = (0, false);
    while let Some(c) = line[at..].chars().next() {
        let here = &line[at..];
        let mut named = names.iter();
        let name = named.find(|(name, _)| here.starts_with(name.as_str()) && whole(line, at, name));
        match name {
            Some((name, own)) => {
                found = true;
                out.push_str(own);
                at += name.len();
                at += place_len(&line[at..]);
            }
            None => {
                out.push(c);
                at += c.len_utf8();
            }
        }
    }
    found.then_some(out)
}

/// The report of a check that read the effective configuration, `written`
/// from the scene's folder, as a report of the scene's own tsconfig.json:
/// the creator changes a setting there, and the file the compiler read is
/// written again by the next build. Wherever the report names that file, by
/// its path from the scene's folder or by its whole path below `root`, with
/// `/` or `\`, it names the scene's tsconfig.json in the same form, without a
/// line or a column; a file whose name only starts or ends as that one is
/// another file ([`whole`]): an error line, the summary below the errors and its table, and an
/// error that quotes the path. An error placed in the effective
/// configuration reads `tsconfig.json: error TS…`. The lines of the
/// effective configuration that the pretty output shows below such an error
/// are left out.
pub fn at_own_config(report: &str, written: &str, root: &Path) -> String {
    let both = |file: &Path| {
        let file = crate::paths::posix(file);
        [file.replace('/', "\\"), file]
    };
    // The whole path first: it has the one from the scene's folder at its end.
    let whole = both(&root.join(written)).into_iter();
    let whole = whole.zip(both(&root.join(OWN_CONFIG)));
    let below = both(Path::new(written)).into_iter();
    let below = below.zip(std::iter::repeat(OWN_CONFIG.to_string()));
    let names: Vec<(String, String)> = whole.chain(below).collect();
    let mut out: Vec<String> = Vec::new();
    let mut shown = false;
    for line in report.lines() {
        let plain = crate::start::ansi::strip(line);
        // Below an error, the pretty output shows the line of the file, with
        // its number, and marks the place under it.
        let numbered = plain.starts_with(|c: char| c.is_ascii_digit() || c == ' ');
        let excerpt = line.starts_with('\u{1b}') && numbered && !plain.contains("error TS");
        if shown && (excerpt || plain.trim().is_empty()) {
            continue;
        }
        let Some(own) = renamed(&plain, &names) else {
            shown = false;
            out.push(line.to_string());
            continue;
        };
        // `tsconfig.json - error`, as the pretty output has it after a place.
        let placed = own.strip_prefix(OWN_CONFIG);
        let placed = placed.and_then(|rest| rest.strip_prefix(" - error TS"));
        shown = placed.is_some() || own.starts_with(&format!("{OWN_CONFIG}: error TS"));
        out.push(match placed {
            Some(rest) => format!("{OWN_CONFIG}: error TS{rest}"),
            None => own,
        });
    }
    out.join("\n")
}

/// A package's tsconfig: not the scene's to edit.
fn packaged(file: &str) -> bool {
    file.split(['/', '\\']).any(|part| part == "node_modules")
}

/// The package a file under `node_modules` is of: `@dcl/sdk` for
/// `node_modules/@dcl/sdk/types/tsconfig.ecs7.json`.
fn package_of(file: &str) -> String {
    let parts: Vec<&str> = file.split(['/', '\\']).collect();
    let after = parts.iter().rposition(|part| *part == "node_modules");
    let below = after.map_or(&parts[..], |at| &parts[at + 1..]);
    let taken = match below.first() {
        Some(scope) if scope.starts_with('@') => 2,
        _ => 1,
    };
    below[..taken.min(below.len())].join("/")
}

/// A setting that the effective configuration of [`crate::tsconfig`] leaves
/// out or rewrites, so that the compiler does not come to it
/// ([`crate::tsconfig::neutral_setting`]), and a `paths` target without `./`.
fn neutral(kind: Kind, option: &str, value: Option<&str>) -> bool {
    kind == Kind::Paths || crate::tsconfig::neutral_setting(option, value)
}

/// Whether the report rejects a setting that the compiler is not to come to
/// ([`neutral`]): it then read the scene's own tsconfig.json where the
/// effective configuration was due, and
/// [`crate::tsconfig::not_effective`] says why.
pub fn rejects_a_neutral_setting(report: &str) -> bool {
    let mut all = rejected(report).into_iter();
    all.any(|(kind, option, value)| neutral(kind, &option, value.as_deref()))
}

/// The steps for the tsconfig settings the report rejects: the file to edit,
/// the setting and the edit. `chain` is the chain the effective
/// configuration is built from ([`crate::tsconfig::chain`]), and `root` the
/// scene's folder, which the steps name the files from. The compiler reports an option at the file it was
/// given, which may be the effective configuration: the file that sets it is
/// found here. A tsconfig under `node_modules` is a package's, and the edit
/// is then a setting of the scene's own file that overrides it; for an option
/// TypeScript 7 does not know there is no such setting, and the step names
/// the package. A setting the build takes care of itself ([`neutral`]) has
/// no step.
pub fn config_steps(report: &str, chain: &[Config], root: &Path) -> Vec<String> {
    let rejected = rejected(report).into_iter();
    let rejected =
        rejected.filter(|(kind, option, value)| !neutral(*kind, option, value.as_deref()));
    rejected
        .map(|(kind, option, value)| {
            // A null clears a setting: no file sets it then.
            let set = crate::tsconfig::setting(chain, &option);
            let set = set.filter(|(_, at)| **at != JsValue::Null);
            let file = set.map(|(file, _)| crate::ux::rel_to(root, file).replace('\\', "/"));
            let file = file.as_deref().unwrap_or("tsconfig.json");
            let packaged = packaged(file);
            // As the tsconfig writes it (`es5`), else as tsc does (`ES5`).
            let was = set
                .and_then(|(_, at)| at.as_str())
                .or(value.as_deref())
                .unwrap_or("its value");
            let instead = match option.as_str() {
                "moduleResolution" => Some("bundler"),
                "target" => Some("es2020"),
                "module" => Some("esnext"),
                _ => None,
            };
            match (kind, instead, packaged) {
                (Kind::Unknown, _, false) => format!(
                    "remove {option} from {file}, or correct its name: TypeScript 7 has no option \
                     of that name"
                ),
                (Kind::Unknown, _, true) => format!(
                    "install a version of {} whose tsconfig does not set {option}: {file} sets \
                     it, TypeScript 7 has no option of that name, and a tsconfig.json cannot \
                     unset what a file it extends sets",
                    package_of(file)
                ),
                (_, Some(instead), false) => {
                    format!("set {option} to {instead} in {file}: TypeScript 7 does not take {was}")
                }
                (_, Some(instead), true) => format!(
                    "set {option} to {instead} in tsconfig.json: {file} sets {was}, which \
                     TypeScript 7 does not take"
                ),
                (Kind::Argument | Kind::Paths, None, false) => {
                    format!("set {option} in {file} to one of the values the error lists")
                }
                (Kind::Argument | Kind::Paths, None, true) => format!(
                    "set {option} in tsconfig.json to one of the values the error lists: {file} \
                     sets one that TypeScript 7 does not take"
                ),
                (Kind::Removed, None, true) => match value {
                    Some(value) => format!(
                        "add \"{option}\": null to compilerOptions in tsconfig.json: {file} sets \
                         {option} to {value}, which TypeScript 7 does not take"
                    ),
                    None => format!(
                        "add \"{option}\": null to compilerOptions in tsconfig.json: {file} sets \
                         {option}, which TypeScript 7 removed"
                    ),
                },
                (Kind::Removed, None, false) => match value {
                    Some(value) => format!(
                        "remove {option} from {file}: TypeScript 7 does not take {value} for it"
                    ),
                    None => format!("remove {option} from {file}: TypeScript 7 removed it"),
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A chain from its files, the nearest first, each named from the
    /// scene's folder.
    fn chain(docs: &[(&str, &str)]) -> Vec<Config> {
        let config = |(file, doc): &(&str, &str)| {
            let doc = dcl_scene_authoring::jsjson::parse(doc).unwrap();
            Config::new(Path::new("/scene").join(file), doc)
        };
        docs.iter().rev().map(config).collect()
    }

    /// The steps for one line of a TypeScript 7.0.2 report, as it writes it.
    fn steps(line: &str, docs: &[(&str, &str)]) -> Vec<String> {
        config_steps(&format!("{line}\n"), &chain(docs), Path::new("/scene"))
    }

    const REMOVED: &str = "has been removed. Please remove it from your configuration.";

    /// What TypeScript 7.0.2 says of `"module": "amd"` when it reads the
    /// effective configuration: without colours, and as a terminal gets it.
    const AMD_PLAIN: &str = "\
.dcl-cache/tsconfig.json(11,3): error TS5095: Option 'bundler' can only be used when 'module' is set to 'preserve', 'commonjs', or 'es2015' or later.
.dcl-cache/tsconfig.json(13,15): error TS5108: Option 'module=AMD' has been removed. Please remove it from your configuration.";
    const AMD_PRETTY: &str = "\
\u{1b}[96m.dcl-cache/tsconfig.json\u{1b}[0m:\u{1b}[93m11\u{1b}[0m:\u{1b}[93m3\u{1b}[0m - \u{1b}[91merror\u{1b}[0m\u{1b}[90m TS5095: \u{1b}[0mOption 'bundler' can only be used when 'module' is set to 'preserve', 'commonjs', or 'es2015' or later.

\u{1b}[7m11\u{1b}[0m   \"compilerOptions\": {
\u{1b}[7m  \u{1b}[0m \u{1b}[91m  ~~~~~~~~~~~~~~~~~\u{1b}[0m

\u{1b}[96m.dcl-cache/tsconfig.json\u{1b}[0m:\u{1b}[93m13\u{1b}[0m:\u{1b}[93m15\u{1b}[0m - \u{1b}[91merror\u{1b}[0m\u{1b}[90m TS5108: \u{1b}[0mOption 'module=AMD' has been removed. Please remove it from your configuration.

\u{1b}[7m13\u{1b}[0m     \"module\": \"amd\",
\u{1b}[7m  \u{1b}[0m \u{1b}[91m              ~~~~~\u{1b}[0m


Found 2 errors in the same file, starting at: .dcl-cache/tsconfig.json\u{1b}[90m:11\u{1b}[0m
";
    const AMD_OWN: &str = "\
tsconfig.json: error TS5095: Option 'bundler' can only be used when 'module' is set to 'preserve', 'commonjs', or 'es2015' or later.
tsconfig.json: error TS5108: Option 'module=AMD' has been removed. Please remove it from your configuration.";

    fn own(report: &str) -> String {
        at_own_config(report, ".dcl-cache/tsconfig.json", Path::new("/scene"))
    }

    /// No line of a report names the file the next build writes again: each
    /// error of the effective configuration is one of the scene's
    /// tsconfig.json, with no line and no column.
    #[test]
    fn an_error_of_the_effective_configuration_is_reported_at_the_scenes_own_file() {
        assert_eq!(own(AMD_PLAIN), AMD_OWN);
        let footer = "Found 2 errors in the same file, starting at: tsconfig.json";
        assert_eq!(own(AMD_PRETTY), format!("{AMD_OWN}\n{footer}"));
        // As the build has it, with the highlight turned grey.
        let grey = AMD_PRETTY.replace("\u{1b}[7m", "\u{1b}[90m");
        assert_eq!(own(&grey), format!("{AMD_OWN}\n{footer}"));

        let inputs = "error TS18003: No inputs were found in config file \
                      '/scene/.dcl-cache/tsconfig.json'. Specified 'include' paths were \
                      '[\"/scene/src\"]'.";
        assert_eq!(own(inputs), inputs.replace(".dcl-cache/", ""));
        // The summary of errors in several files, and its table.
        let table = "Found 3 errors in 2 files.\n\nErrors  Files\n     2  \
                     .dcl-cache/tsconfig.json\u{1b}[90m:11\u{1b}[0m\n     1  src/index.ts\u{1b}[90m:3\u{1b}[0m";
        assert_eq!(
            own(table),
            "Found 3 errors in 2 files.\n\nErrors  Files\n     2  tsconfig.json\n     1  \
             src/index.ts\u{1b}[90m:3\u{1b}[0m"
        );
        // The path as Windows writes it, and the whole path.
        let windows = "C:\\scene\\.dcl-cache\\tsconfig.json(4,5): error TS5095: Option.\n\
                       .dcl-cache\\tsconfig.json:4:5 - error TS5095: Option.\n\
                       /scene/.dcl-cache/tsconfig.json:4 and (4,x) and tsconfig.json(1,2)";
        assert_eq!(
            own(windows),
            "C:\\scene\\tsconfig.json: error TS5095: Option.\n\
             tsconfig.json: error TS5095: Option.\n\
             /scene/tsconfig.json and (4,x) and tsconfig.json(1,2)"
        );
        // A file whose name only starts or ends as the written one is
        // another file: the cases `@dcl/sdk-commands` leaves too.
        let removed = "error TS5108: Option 'target=ES5' has been removed.";
        for other in [
            ".dcl-cache/tsconfig.json.ts",
            ".dcl-cache/tsconfig.json5",
            "lib/.dcl-cache/tsconfig.json",
            "x.dcl-cache/tsconfig.json",
            "/scene/.dcl-cache/tsconfig.json-old",
        ] {
            let line = format!("{other}(4,15): {removed}");
            assert_eq!(own(&line), line);
        }
        // An error of the code is left as it is, also below one of a setting
        // and in a file whose name starts with a digit.
        let code = "3d/model.ts(1,7): error TS2322: Type 'string' is not assignable to type \
                    'number'.\n\u{1b}[96m3d/model.ts\u{1b}[0m:1:7 - error TS2322: Type.";
        assert_eq!(own(code), code);
        let both = format!("{AMD_PLAIN}\n{code}");
        assert_eq!(own(&both), format!("{AMD_OWN}\n{code}"));
    }

    /// An error placed at the scene's tsconfig.json is one of a setting,
    /// also when no step spells its edit out: one step says where the
    /// settings are, and no step speaks of type errors.
    #[test]
    fn an_error_at_the_scenes_tsconfig_without_a_step_of_its_own_has_one_step() {
        let step = other_config_step(AMD_OWN).unwrap();
        assert!(step.starts_with("change the settings the errors above name in tsconfig.json"));
        assert!(
            !step.contains('\n') && !step.contains(".dcl-cache"),
            "{step}"
        );
        assert!(config_only(AMD_OWN));
        assert!(config_only(&own(AMD_PRETTY)));
        let amd = [("tsconfig.json", r#"{"compilerOptions":{"module":"amd"}}"#)];
        assert_eq!(
            steps(AMD_OWN, &amd),
            ["set module to esnext in tsconfig.json: TypeScript 7 does not take amd"]
        );

        // Each of these has a step of its own, or is not of a setting.
        let removed = format!("tsconfig.json(3,35): error TS5108: Option 'target=ES5' {REMOVED}");
        assert_eq!(other_config_step(&removed), None);
        assert!(config_only(&removed));
        let code = "src/index.ts(1,7): error TS2322: Type 'string' is not assignable.";
        assert_eq!(other_config_step(code), None);
        assert!(!config_only(code));
        assert!(!config_only(&format!("{AMD_OWN}\n{code}")));
        let pretty = "\u{1b}[96mtsconfig.json\u{1b}[0m:\u{1b}[93m2\u{1b}[0m:\u{1b}[93m3\u{1b}[0m \
                      - \u{1b}[91merror\u{1b}[0m\u{1b}[90m TS5095: \u{1b}[0mOption 'bundler'.";
        assert!(other_config_step(pretty).is_some());
        assert!(config_only(pretty));
    }

    #[test]
    fn the_embedded_compiler_unpacks_once_and_is_the_pinned_one() {
        if crate::init::TYPESCRIPT_PLATFORM_PACKAGE.is_none() {
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let locate = || locate_in(Some(home.path()));
        let tsc = locate().unwrap();
        let package = tsc.ancestors().nth(2).unwrap();
        assert_eq!(
            package,
            home.path()
                .join("dcl-scene-cli/typescript")
                .join(crate::init::TYPESCRIPT_COMPILER_KEY)
        );
        let manifest = std::fs::read_to_string(package.join("package.json")).unwrap();
        let version = format!("\"version\": \"{}\"", crate::init::TYPESCRIPT_VERSION);
        assert!(manifest.contains(&version), "{manifest}");
        let ran = std::process::Command::new(&tsc).arg("--version").output();
        let ran = String::from_utf8_lossy(&ran.unwrap().stdout).into_owned();
        assert!(ran.contains(crate::init::TYPESCRIPT_VERSION), "{ran}");
        let written = std::fs::metadata(&tsc).unwrap().modified().unwrap();
        assert_eq!(locate().unwrap(), tsc);
        assert_eq!(
            std::fs::metadata(&tsc).unwrap().modified().unwrap(),
            written,
            "a second call writes nothing"
        );
    }

    /// Not a test of its own: one of the processes of the test below, which
    /// names the cache directory and the moment to start.
    #[test]
    fn unpacks_beside_another_process() {
        let Some(home) = std::env::var_os(BESIDE_HOME) else {
            return;
        };
        let at: u64 = std::env::var(BESIDE_AT).unwrap().parse().unwrap();
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(at);
        if let Ok(wait) = at.duration_since(std::time::SystemTime::now()) {
            std::thread::sleep(wait);
        }
        let tsc = locate_in(Some(Path::new(&home))).unwrap();
        let ran = std::process::Command::new(&tsc).arg("--version").output();
        let ran = String::from_utf8_lossy(&ran.unwrap().stdout).into_owned();
        assert!(ran.contains(crate::init::TYPESCRIPT_VERSION), "{ran}");
    }

    const BESIDE_HOME: &str = "DCL_SCENE_CLI_TEST_UNPACK_HOME";
    const BESIDE_AT: &str = "DCL_SCENE_CLI_TEST_UNPACK_AT";

    /// Four processes find an empty cache at the same moment: each unpacks,
    /// each runs what it unpacked, and the tree they leave is whole.
    #[test]
    fn processes_unpacking_at_once_all_end_with_a_good_tree() {
        use sha2::{Digest, Sha256};
        if crate::init::TYPESCRIPT_PLATFORM_PACKAGE.is_none() {
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let at = std::time::SystemTime::now() + std::time::Duration::from_millis(1500);
        let at = at
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let children: Vec<_> = (0..4)
            .map(|_| {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "typescript::tests::unpacks_beside_another_process",
                    ])
                    .args(["--nocapture", "--test-threads", "1"])
                    .env(BESIDE_HOME, home.path())
                    .env(BESIDE_AT, at.to_string())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .unwrap()
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|child| child.wait_with_output().unwrap())
            .collect();
        for child in &children {
            let said = String::from_utf8_lossy(&child.stdout);
            assert!(
                child.status.success() && said.contains("1 passed"),
                "{child:?}"
            );
        }
        let root = home
            .path()
            .join("dcl-scene-cli/typescript")
            .join(crate::init::TYPESCRIPT_COMPILER_KEY);
        for entry in crate::init::TYPESCRIPT_COMPILER_FILES {
            let digest = Sha256::digest(std::fs::read(root.join(entry.rel)).unwrap());
            let sha: String = digest.iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(sha, entry.sha256, "{}", entry.rel);
        }
        let staged = |dir: &str| {
            let names = std::fs::read_dir(root.join(dir)).unwrap();
            let names = names.map(|entry| entry.unwrap().file_name().into_string().unwrap());
            names
                .filter(|name| name.ends_with(".tmp"))
                .collect::<Vec<_>>()
        };
        assert_eq!((staged(""), staged("lib")), (vec![], vec![]));
    }

    /// A build target outside typescript-release.lock: nothing is unpacked or
    /// started, and the error says what there is to do.
    #[test]
    fn a_build_with_no_compiler_for_its_platform_says_so() {
        assert_eq!(
            platform_package(Some("@typescript/x")).unwrap(),
            "@typescript/x"
        );
        let err = platform_package(None).unwrap_err();
        let rendered = crate::ux::render(&err, false, false);
        let what = format!(
            "Error: this dcl-scene-cli has no TypeScript compiler for {} {}\n",
            std::env::consts::OS,
            std::env::consts::ARCH
        );
        assert!(rendered.starts_with(&what), "{rendered}");
        assert!(rendered.contains("try: to build without type checking, pass --skip-type-check"));
        assert!(rendered.contains("try: to type check, use a dcl-scene-cli built for"));
    }

    const BASE_URL: &str = "tsconfig.json(7,5): error TS5102: Option 'baseUrl' has been removed. \
                            Please remove it from your configuration.\n  Use '\"paths\": {\"*\": \
                            [\"./src/*\"]}' instead.";
    const BARE: &str = "tsconfig.json(8,27): error TS5090: Non-relative paths are not allowed. \
                        Did you forget a leading './'?";

    /// What a build takes care of itself, in the scene's file or in the
    /// configuration it hands the compiler: no step asks for the edit,
    /// whichever file sets it.
    #[test]
    fn a_setting_the_build_takes_care_of_has_no_step() {
        let sdk = "node_modules/@dcl/sdk/types/tsconfig.ecs7.json";
        let scene = r#"{ "extends": "@dcl/sdk/types/tsconfig.ecs7.json", "compilerOptions": {
            "baseUrl": ".", "paths": { "@lib/*": ["lib/*"] } } }"#;
        let published = r#"{ "compilerOptions": { "moduleResolution": "node",
            "downlevelIteration": true, "suppressExcessPropertyErrors": false } }"#;
        let docs = [("tsconfig.json", scene), (sdk, published)];
        let lines = [
            BASE_URL.to_string(),
            BARE.to_string(),
            format!("tsconfig.json(2,3): error TS5102: Option 'downlevelIteration' {REMOVED}"),
            format!("tsconfig.json(2,3): error TS5108: Option 'moduleResolution=node10' {REMOVED}"),
            format!(
                "tsconfig.json(2,3): error TS5108: Option 'moduleResolution=Classic' {REMOVED}"
            ),
            format!(
                "{sdk}(11,5): error TS5023: Unknown compiler option 'suppressExcessPropertyErrors'."
            ),
        ];
        for line in &lines {
            assert_eq!(steps(line, &docs), [] as [&str; 0], "{line}");
            assert_eq!(steps(line, &[]), [] as [&str; 0], "{line}");
            assert!(rejects_a_neutral_setting(line), "{line}");
        }
        let all = lines.join("\n");
        assert_eq!(steps(&all, &docs), [] as [&str; 0]);
        assert!(config_only(&all));
        for other in [
            format!("tsconfig.json(9,5): error TS5102: Option 'outFile' {REMOVED}"),
            format!("tsconfig.json(9,5): error TS5108: Option 'moduleResolution=node16' {REMOVED}"),
            "tsconfig.json(9,5): error TS5023: Unknown compiler option 'charset'.".to_string(),
            "src/index.ts(3,7): error TS2322: Type 'string' is not assignable.".to_string(),
        ] {
            assert!(!rejects_a_neutral_setting(&other), "{other}");
        }
    }

    #[test]
    fn a_report_of_tsconfig_settings_alone_is_told_from_one_with_type_errors() {
        let typed = "src/index.ts(3,7): error TS2322: Type 'string' is not assignable to type \
                     'number'.";
        let pretty = "\x1b[96mtsconfig.json\x1b[0m:\x1b[93m8\x1b[0m:\x1b[93m5\x1b[0m - \
                      \x1b[91merror\x1b[0m\x1b[90m TS5102: \x1b[0mOption 'baseUrl' has been removed.";
        assert!(config_only(&format!("{BASE_URL}\n{BARE}\n")));
        assert!(config_only(pretty));
        for code in ["TS5108", "TS5023", "TS6046"] {
            assert!(config_only(&format!("tsconfig.json(1,1): error {code}: x")));
        }
        assert!(!config_only(&format!("{BASE_URL}\n{typed}\n")));
        assert!(!config_only(typed));
        assert!(!config_only(
            "error TS18003: No inputs were found in config file"
        ));
        assert!(!config_only(""), "no error line: tsc itself failed");
    }

    #[test]
    fn a_removed_target_or_module_is_set_to_one_typescript_7_takes() {
        let es5 = format!("tsconfig.json(9,15): error TS5108: Option 'target=ES5' {REMOVED}");
        let es3 = "tsconfig.json(9,15): error TS6046: Argument for '--target' option must be: \
                   'es6', 'es2015', 'esnext'.";
        let amd = format!("tsconfig.json(9,15): error TS5108: Option 'module=AMD' {REMOVED}");
        let none = "tsconfig.json(9,15): error TS6046: Argument for '--module' option must be: \
                    'commonjs', 'es6', 'preserve'.";
        for (line, option, written, instead) in [
            (es5.as_str(), "target", "es5", "es2020"),
            (es3, "target", "es3", "es2020"),
            (amd.as_str(), "module", "amd", "esnext"),
            (none, "module", "none", "esnext"),
        ] {
            let scene = format!(r#"{{ "compilerOptions": {{ "{option}": "{written}" }} }}"#);
            assert_eq!(
                steps(line, &[("tsconfig.json", &scene)]),
                [format!(
                    "set {option} to {instead} in tsconfig.json: TypeScript 7 does not take \
                     {written}"
                )]
            );
        }
        let jsx = "tsconfig.json(3,12): error TS6046: Argument for '--jsx' option must be: \
                   'preserve', 'react'.";
        assert_eq!(
            steps(jsx, &[]),
            ["set jsx in tsconfig.json to one of the values the error lists"]
        );
    }

    #[test]
    fn out_file_and_an_option_turned_off_are_removed() {
        let line = format!("tsconfig.json(9,5): error TS5102: Option 'outFile' {REMOVED}");
        assert_eq!(
            steps(&line, &[]),
            ["remove outFile from tsconfig.json: TypeScript 7 removed it"]
        );
        for option in [
            "alwaysStrict",
            "esModuleInterop",
            "allowSyntheticDefaultImports",
        ] {
            let line =
                format!("tsconfig.json(9,21): error TS5108: Option '{option}=false' {REMOVED}");
            let scene = format!(r#"{{ "compilerOptions": {{ "{option}": false }} }}"#);
            assert_eq!(
                steps(&line, &[("tsconfig.json", &scene)]),
                [format!(
                    "remove {option} from tsconfig.json: TypeScript 7 does not take false for it"
                )]
            );
        }
    }

    #[test]
    fn an_option_typescript_7_does_not_know_is_removed() {
        for option in [
            "suppressImplicitAnyIndexErrors",
            "noImplicitUseStrict",
            "keyofStringsOnly",
            "noStrictGenericChecks",
            "charset",
            "out",
            "importsNotUsedAsValues",
            "preserveValueImports",
        ] {
            let line =
                format!("tsconfig.json(9,5): error TS5023: Unknown compiler option '{option}'.");
            assert_eq!(
                steps(&line, &[]),
                [format!(
                    "remove {option} from tsconfig.json, or correct its name: TypeScript 7 has \
                     no option of that name"
                )]
            );
        }
    }

    /// A package's file is not the scene's to edit, and `extends` is not to
    /// be replaced: each step is a setting of tsconfig.json that overrides
    /// the package's, or names the package when no setting can.
    #[test]
    fn a_setting_of_a_package_tsconfig_is_overridden_in_the_scene() {
        let kit = "node_modules/@studio/kit/tsconfig.json";
        let docs = [
            (
                "tsconfig.json",
                r#"{ "extends": "@studio/kit/tsconfig.json" }"#,
            ),
            (
                kit,
                r#"{ "compilerOptions": { "target": "es5", "outFile": "out.js", "charset": "utf8",
                    "alwaysStrict": false, "jsx": "native" } }"#,
            ),
        ];
        // The compiler names the file it was given: here the effective
        // configuration, which has the settings of the whole chain.
        let given = ".dcl-cache/tsconfig.json";
        let report = format!(
            "{given}(4,15): error TS5108: Option 'target=ES5' {REMOVED}\n\
             {given}(5,5): error TS5102: Option 'outFile' {REMOVED}\n\
             {given}(6,5): error TS5023: Unknown compiler option 'charset'.\n\
             {given}(7,21): error TS5108: Option 'alwaysStrict=false' {REMOVED}\n\
             {given}(8,12): error TS6046: Argument for '--jsx' option must be: 'preserve', 'react'.\n"
        );
        let got = config_steps(&report, &chain(&docs), Path::new("/scene"));
        assert_eq!(
            got,
            [
                format!(
                    "set target to es2020 in tsconfig.json: {kit} sets es5, which TypeScript 7 \
                     does not take"
                ),
                format!(
                    "add \"outFile\": null to compilerOptions in tsconfig.json: {kit} sets \
                     outFile, which TypeScript 7 removed"
                ),
                format!(
                    "install a version of @studio/kit whose tsconfig does not set charset: {kit} \
                     sets it, TypeScript 7 has no option of that name, and a tsconfig.json \
                     cannot unset what a file it extends sets"
                ),
                format!(
                    "add \"alwaysStrict\": null to compilerOptions in tsconfig.json: {kit} sets \
                     alwaysStrict to false, which TypeScript 7 does not take"
                ),
                format!(
                    "set jsx in tsconfig.json to one of the values the error lists: {kit} sets \
                     one that TypeScript 7 does not take"
                ),
            ]
        );
        for step in &got {
            assert!(!step.contains("\"extends\""), "{step}");
            let edit = step.split(':').next().unwrap();
            assert!(!edit.contains("node_modules"), "{step}");
        }
        assert!(!rejects_a_neutral_setting(&report));

        // The scene's own value is the nearest: nothing of the package's is named.
        let overridden = [
            (
                "tsconfig.json",
                r#"{ "compilerOptions": { "target": "ES3" } }"#,
            ),
            docs[1],
        ];
        let line = format!("{given}(2,3): error TS5108: Option 'target=ES5' {REMOVED}");
        assert_eq!(
            steps(&line, &overridden),
            ["set target to es2020 in tsconfig.json: TypeScript 7 does not take ES3"]
        );
        // An option has one spelling: the compiler does not take `Target`
        // for `target`, so the package's setting is the one that applies.
        let other_case = [
            (
                "tsconfig.json",
                r#"{ "compilerOptions": { "Target": "ES3" } }"#,
            ),
            docs[1],
        ];
        assert_eq!(steps(&line, &other_case), [got[0].clone()]);
        // A file of the scene that tsconfig.json extends is the person's own.
        let local = [
            ("tsconfig.json", r#"{ "extends": "./config/base.json" }"#),
            (
                "config/base.json",
                r#"{ "compilerOptions": { "outFile": "out.js" } }"#,
            ),
        ];
        let line = format!("{given}(5,5): error TS5102: Option 'outFile' {REMOVED}");
        assert_eq!(
            steps(&line, &local),
            ["remove outFile from config/base.json: TypeScript 7 removed it"]
        );
        assert_eq!(package_of("node_modules/a/node_modules/kit/x.json"), "kit");
    }

    #[test]
    fn pretty_output_is_read_through_its_colours_and_type_errors_give_no_step() {
        let pretty = "\x1b[96mtsconfig.json\x1b[0m:\x1b[93m8\x1b[0m:\x1b[93m5\x1b[0m - \
                      \x1b[91merror\x1b[0m\x1b[90m TS5102: \x1b[0mOption 'outFile' has been removed.";
        let got = steps(pretty, &[]);
        assert!(
            got[0].starts_with("remove outFile from tsconfig.json"),
            "{got:?}"
        );
        let types = "src/index.ts(3,7): error TS2322: Type 'string' is not assignable to type \
                     'number'.";
        assert!(steps(types, &[]).is_empty());
        assert_eq!(steps(&format!("{pretty}\n{pretty}"), &[]).len(), 1);
    }
}
