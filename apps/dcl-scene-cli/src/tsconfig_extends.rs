//! The file an `extends` value of a tsconfig names. The cases of
//! `library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7/extends.json`
//! hold this reader and the one of `@dcl/sdk-commands` to the same file, and
//! say for each what TypeScript 7.0.2 reads:
//! - a value that starts with `./` or `../`, or an absolute one, is a path
//!   from the folder of the file that has it: that file, or the path with
//!   `.json` when there is no such file and the path does not end with
//!   `.json`;
//! - any other value is looked up in the `node_modules` of the folder and of
//!   each folder above it. It is a file (`.json` in the place of `.ts`, `.js`
//!   or `.json`, or added) or a folder: the `tsconfig` of its package.json,
//!   then its `tsconfig.json`. The file found is the file its links lead to:
//!   its own paths are from where it really is;
//! - a value that starts with `#`, a package whose package.json has an
//!   `exports` member, and the name of the package the file is in when its
//!   package.json has `exports`, name no file here: what `imports` and
//!   `exports` map is the compiler's to read. The chain is then not complete
//!   ([`crate::tsconfig::Chain::complete`]), and the compiler reads the
//!   scene's own file.
//!
//! One [`Resolver`] reads the values of one chain: it reads the package.json
//! of a folder once, whatever the number of values looked up from it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use dcl_scene_authoring::jsjson::{self, JsValue};

use crate::paths::{absolute, lexical};
use crate::tsconfig::{NESTED, read_capped};

/// The reader of the `extends` values of one chain, with what each
/// package.json it met says ([`manifest`]).
#[derive(Default)]
pub struct Resolver {
    manifests: HashMap<PathBuf, Option<Manifest>>,
}

impl Resolver {
    /// The file the `extends` value `value` of the tsconfig `from` names.
    /// None when it names no file, or one only the compiler can name.
    pub fn extended(&mut self, from: &Path, value: &str) -> Option<PathBuf> {
        let dir = from.parent()?;
        let name = value.replace('\\', "/");
        if name.is_empty() {
            return None;
        }
        if name.starts_with("./") || name.starts_with("../") || absolute(&name) {
            let file = lexical(&dir.join(&name));
            if file.is_file() {
                return Some(file);
            }
            let mut json = file.into_os_string();
            json.push(".json");
            let json = PathBuf::from(json);
            return (!name.ends_with(".json") && json.is_file()).then_some(json);
        }
        if name.starts_with('#') || name.contains(':') || self.own_name(dir, &name) {
            return None;
        }
        let folders = dir.ancestors();
        let mut folders =
            folders.filter(|at| at.file_name().is_none_or(|name| name != "node_modules"));
        let found = folders.find_map(|at| self.installed(&at.join("node_modules"), &name))?;
        dunce::canonicalize(found?).ok()
    }

    /// [`manifest`] of `folder`, read when this reader has not met it.
    fn manifest(&mut self, folder: &Path) -> Option<Manifest> {
        if let Some(known) = self.manifests.get(folder) {
            return known.clone();
        }
        let read = manifest(folder);
        self.manifests.insert(folder.to_path_buf(), read.clone());
        read
    }

    /// Whether `name` is, or is below, the name of the package the folder
    /// `dir` is in, the nearest package.json at or above it, when that
    /// package.json has `exports`: the compiler reads such a value through
    /// them.
    fn own_name(&mut self, dir: &Path, name: &str) -> bool {
        let Some(own) = dir.ancestors().find_map(|at| self.manifest(at)) else {
            return false;
        };
        let below = |own: &String| name.strip_prefix(own.as_str());
        let named = own.name.as_ref().and_then(below);
        own.exports && named.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    }

    /// What `name` is in one `node_modules`: None when its package is not
    /// there, and no file when the package is there and does not give one,
    /// which ends the search of the folders above.
    fn installed(&mut self, node_modules: &Path, name: &str) -> Option<Option<PathBuf>> {
        let slash = match (name.starts_with('@'), name.find('/')) {
            (true, Some(first)) => name[first + 1..].find('/').map(|at| first + 1 + at),
            (_, first) => first.filter(|_| !name.starts_with('@')),
        };
        let package = slash.map_or(name, |at| &name[..at]);
        let root = self.manifest(&node_modules.join(package));
        // A file `exports` might hide is not read.
        if root.as_ref().is_some_and(|root| root.exports) {
            return Some(None);
        }
        let candidate = lexical(&node_modules.join(name));
        let own = match slash {
            Some(_) => self.manifest(&candidate),
            None => root,
        };
        let named = own.and_then(|own| own.tsconfig);
        file(&candidate)
            .or_else(|| in_folder(&candidate, named.as_deref()))
            .map(Some)
    }
}

/// Whether `text` has at most `most` objects and lists one inside the other.
fn nested_within(text: &str, most: usize) -> bool {
    let (mut depth, mut string, mut escaped) = (0_usize, false, false);
    for byte in text.bytes() {
        match (string, escaped, byte) {
            (true, true, _) => escaped = false,
            (true, false, b'\\') => escaped = true,
            (_, false, b'"') => string = !string,
            (false, _, b'{' | b'[') => depth += 1,
            (false, _, b'}' | b']') => depth = depth.saturating_sub(1),
            _ => {}
        }
        if depth > most {
            return false;
        }
    }
    true
}

/// What the package.json of a folder says to this reader: whether it has an
/// `exports` member, of any value, its `name` and its `tsconfig`, each when
/// it is a string that is not empty.
#[derive(Clone, Default)]
struct Manifest {
    exports: bool,
    name: Option<String>,
    tsconfig: Option<String>,
}

/// The package.json of `folder`: None when the folder has none. One that is
/// not read has no member: one that is no plain file, is over
/// [`crate::tsconfig::FILE_BYTES`], is nested deeper than [`NESTED`], is not
/// JSON, or is not an object.
fn manifest(folder: &Path) -> Option<Manifest> {
    let file = folder.join("package.json");
    std::fs::symlink_metadata(&file).ok()?;
    let read = || {
        let bytes = read_capped(&file)?;
        let text = String::from_utf8_lossy(&bytes);
        // The parser goes one call deeper for each object and list.
        if !nested_within(&text, NESTED) {
            return None;
        }
        let parsed = jsjson::parse(&text).ok()?;
        let JsValue::Object(_) = &parsed else {
            return None;
        };
        let text = |name: &str| {
            let value = parsed.get(name).and_then(JsValue::as_str);
            value.filter(|value| !value.is_empty()).map(str::to_string)
        };
        Some(Manifest {
            exports: parsed.get("exports").is_some(),
            name: text("name"),
            tsconfig: text("tsconfig"),
        })
    };
    Some(read().unwrap_or_default())
}

/// A file by its name: `.json` in the place of an extension the compiler
/// knows, or added.
fn file(candidate: &Path) -> Option<PathBuf> {
    let base = candidate.file_name()?.to_str()?;
    let known = [".d.ts", ".ts", ".js", ".json"];
    let known = known.iter().find(|extension| base.ends_with(*extension));
    let replaced = known.map(|extension| format!("{}.json", &base[..base.len() - extension.len()]));
    let names = replaced.into_iter().chain([format!("{base}.json")]);
    let mut files = names.map(|name| candidate.with_file_name(name));
    files.find(|file| file.is_file())
}

/// A folder: the `tsconfig` of its package.json, a file or a folder, then
/// its tsconfig.json.
fn in_folder(candidate: &Path, named: Option<&str>) -> Option<PathBuf> {
    let named = named.map(|named| lexical(&candidate.join(named)));
    named
        .and_then(|named| file(&named).or_else(|| file(&named.join("tsconfig"))))
        .or_else(|| file(&candidate.join("tsconfig")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The file a value names, for a reader that has read nothing.
    fn extended(from: &Path, value: &str) -> Option<PathBuf> {
        Resolver::default().extended(from, value)
    }

    /// A scene's folder whose `node_modules/kit` has a tsconfig.json, and
    /// the scene's tsconfig.json, which is not written.
    fn scene_with_kit() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let kit = root.join("node_modules/kit");
        std::fs::create_dir_all(&kit).unwrap();
        std::fs::write(kit.join("tsconfig.json"), "{}").unwrap();
        let from = root.join("tsconfig.json");
        (dir, from, kit)
    }

    /// 200 kB of `[`, of `{"a":` and of `[` inside a string that never
    /// ends: the package.json is not read, the package's tsconfig.json is
    /// found as without one, and the reader comes back.
    #[test]
    fn a_package_json_nested_without_end_reads_as_no_member() {
        for unit in ["[", "{\"a\":", "\"[\\"] {
            let (_dir, from, kit) = scene_with_kit();
            std::fs::write(kit.join("package.json"), unit.repeat(200_000 / unit.len())).unwrap();
            assert_eq!(
                extended(&from, "kit"),
                Some(kit.join("tsconfig.json")),
                "{unit}"
            );
        }
        // At the limit a package.json is read, and past it it is not.
        let nested = |depth: usize| {
            format!(
                "{{ \"exports\": {}1{} }}",
                "[".repeat(depth - 1),
                "]".repeat(depth - 1)
            )
        };
        let (_dir, from, kit) = scene_with_kit();
        std::fs::write(kit.join("package.json"), nested(NESTED)).unwrap();
        assert_eq!(extended(&from, "kit"), None, "exports is read");
        std::fs::write(kit.join("package.json"), nested(NESTED + 1)).unwrap();
        assert_eq!(extended(&from, "kit"), Some(kit.join("tsconfig.json")));
    }

    /// A package.json that is a link to a file without end, and one over
    /// the most bytes a file is read to: neither is read.
    #[cfg(unix)]
    #[test]
    fn a_package_json_without_end_reads_as_no_member() {
        let (_dir, from, kit) = scene_with_kit();
        std::os::unix::fs::symlink("/dev/zero", kit.join("package.json")).unwrap();
        assert_eq!(extended(&from, "kit"), Some(kit.join("tsconfig.json")));

        let (_dir, from, kit) = scene_with_kit();
        let large = format!(
            "{{ \"exports\": {{}}{} }}",
            " ".repeat(crate::tsconfig::FILE_BYTES)
        );
        std::fs::write(kit.join("package.json"), large).unwrap();
        assert_eq!(extended(&from, "kit"), Some(kit.join("tsconfig.json")));
    }

    /// A pipe nobody writes to where a package.json goes is not opened: the
    /// reader comes back, and the package.json has no member.
    #[cfg(unix)]
    #[test]
    fn a_package_json_that_is_a_pipe_is_not_opened() {
        let (_dir, from, kit) = scene_with_kit();
        let made = std::process::Command::new("mkfifo")
            .arg(kit.join("package.json"))
            .status();
        assert!(made.is_ok_and(|status| status.success()));
        let (done, read) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(extended(&from, "kit")));
        let found = read.recv_timeout(std::time::Duration::from_secs(20));
        assert_eq!(
            found,
            Ok(Some(kit.join("tsconfig.json"))),
            "the pipe is not read"
        );
    }

    /// One reader reads the package.json of a folder once: what it said
    /// stands for every value of the chain, and another reader reads the
    /// file as it is then.
    #[test]
    fn a_reader_reads_the_package_json_of_a_folder_once() {
        let (_dir, from, kit) = scene_with_kit();
        let scene = from.parent().unwrap();
        let named = scene.join("node_modules/scene");
        std::fs::create_dir_all(&named).unwrap();
        std::fs::write(named.join("base.json"), "{}").unwrap();
        let own = scene.join("package.json");
        std::fs::write(&own, "{ \"name\": \"scene\", \"exports\": {} }").unwrap();
        std::fs::write(kit.join("package.json"), "{ \"exports\": {} }").unwrap();
        let mut reader = Resolver::default();
        assert_eq!(reader.extended(&from, "scene/base"), None);
        assert_eq!(reader.extended(&from, "kit"), None);
        std::fs::write(&own, "{ \"name\": \"scene\" }").unwrap();
        std::fs::remove_file(kit.join("package.json")).unwrap();
        assert_eq!(reader.extended(&from, "scene/base"), None, "as it was read");
        assert_eq!(reader.extended(&from, "kit"), None, "as it was read");
        let found = Some(named.join("base.json"));
        assert_eq!(Resolver::default().extended(&from, "scene/base"), found);
        assert_eq!(extended(&from, "kit"), Some(kit.join("tsconfig.json")));
    }

    /// `exports`, whatever its value, and a `#` name give no file; the
    /// search does not go on in the folders above.
    #[test]
    fn exports_and_imports_name_no_file() {
        for exports in ["null", "false", "{}", "\"./tsconfig.json\""] {
            let (_dir, from, kit) = scene_with_kit();
            let manifest = format!("{{ \"name\": \"kit\", \"exports\": {exports} }}");
            std::fs::write(kit.join("package.json"), manifest).unwrap();
            for value in ["kit", "kit/tsconfig.json", "kit/tsconfig"] {
                assert_eq!(extended(&from, value), None, "{exports}: {value}");
            }
        }
        let (_dir, from, kit) = scene_with_kit();
        let scene = from.parent().unwrap();
        std::fs::write(
            scene.join("package.json"),
            "{ \"name\": \"scene\", \"imports\": { \"#base\": \"./node_modules/kit/tsconfig.json\" \
             }, \"exports\": { \"./base\": \"./node_modules/kit/tsconfig.json\" } }",
        )
        .unwrap();
        assert_eq!(extended(&from, "#base"), None);
        assert_eq!(extended(&from, "scene/base"), None, "its own name");
        assert_eq!(extended(&from, "scene"), None, "its own name");
        assert_eq!(extended(&from, "kit"), Some(kit.join("tsconfig.json")));
        // A package of that name is found once the scene's has no `exports`.
        let named = scene.join("node_modules/scene");
        std::fs::create_dir_all(&named).unwrap();
        std::fs::write(named.join("base.json"), "{}").unwrap();
        assert_eq!(extended(&from, "scene/base"), None);
        std::fs::write(scene.join("package.json"), "{ \"name\": \"scene\" }").unwrap();
        assert_eq!(extended(&from, "scene/base"), Some(named.join("base.json")));

        // The nearer package has `exports`: the one above is not looked at.
        let below = scene.join("src/node_modules/kit");
        std::fs::create_dir_all(&below).unwrap();
        std::fs::write(below.join("package.json"), "{ \"exports\": {} }").unwrap();
        assert_eq!(extended(&scene.join("src/tsconfig.json"), "kit"), None);
    }

    /// What is kept: a path, a file by its name under a package, and a
    /// package's folder with the `tsconfig` of its package.json.
    #[test]
    fn a_path_a_file_of_a_package_and_a_package_folder_are_found() {
        let (_dir, from, kit) = scene_with_kit();
        let scene = from.parent().unwrap();
        std::fs::write(scene.join("base.json"), "{}").unwrap();
        assert_eq!(extended(&from, "./base"), Some(scene.join("base.json")));
        assert_eq!(
            extended(&from, "./base.json"),
            Some(scene.join("base.json"))
        );
        assert_eq!(extended(&from, "./gone.json"), None);
        assert_eq!(extended(&from, ""), None);

        std::fs::create_dir_all(kit.join("configs")).unwrap();
        std::fs::write(kit.join("configs/strict.json"), "{}").unwrap();
        let strict = Some(kit.join("configs/strict.json"));
        assert_eq!(extended(&from, "kit/configs/strict.json"), strict);
        assert_eq!(extended(&from, "kit/configs/strict"), strict);
        assert_eq!(extended(&from, "kit"), Some(kit.join("tsconfig.json")));
        std::fs::write(
            kit.join("package.json"),
            "{ \"tsconfig\": \"configs/strict\" }",
        )
        .unwrap();
        assert_eq!(extended(&from, "kit"), strict);
        assert_eq!(
            extended(&scene.join("src/deep/tsconfig.json"), "kit"),
            strict,
            "from a folder below, by the node_modules above"
        );
        assert_eq!(extended(&from, "other"), None);
    }
}
