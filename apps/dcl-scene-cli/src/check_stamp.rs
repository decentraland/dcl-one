//! Skip tsc when nothing it would read has changed: the native tsc, started
//! directly, still spends ~40 ms confirming an unchanged scaffold scene, and
//! more on a larger one. The stamp records every file the
//! last passing program read (from tsc's own tsbuildinfo), the configuration
//! the compiler was given, the tsconfig chain, the compiler, and the set of
//! sources under the project; it is written only by a pass and deleted by a
//! failure. The configuration is the file [`crate::tsconfig::config_file`]
//! names: the scene's tsconfig.json, or the effective configuration of its
//! chain, which is written before the stamp is read. So the stamp is of what
//! the compiler really got: a change of the installed SDK's tsconfig, of the
//! scene's own, or of how this CLI reads the two for TypeScript 7 is another
//! configuration, and the stamp of the old one is not trusted.

use crate::scene::Project;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// The folder of a scene that this tool keeps what it can make again in
/// ([`cache_dir`]): a dot-dir, so the watcher skips it and tsc cannot feed
/// back into the rebuild that started it.
pub const CACHE_DIR: &str = ".dcl-cache";
const TSBUILDINFO_NAME: &str = "tsbuildinfo";
const STAMP_NAME: &str = "tscheck.json";

#[derive(serde::Serialize, serde::Deserialize)]
struct Stamp {
    /// Size and mtime of the compiler; hashing 24 MB every build is not worth it.
    tsc: String,
    /// The file the compiler was given with `-p`, as the stamp names files.
    /// It is one of `files`, so its content counts too.
    #[serde(default)]
    config: String,
    files: Vec<Seen>,
    candidates: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize, PartialEq)]
struct Seen {
    rel: String,
    size: u64,
    mtime_ns: u128,
    hash: String,
}

/// The scene's `.dcl-cache/`, made when it is not there, with a `.gitignore`
/// of its own, as `.dcl-one/` has: the folder is this tool's, and no scene's
/// own ignore file lists it. An ignore file that is there is left as it is.
///
/// None when the folder cannot be made, or is not a folder of the scene: a
/// link in its place, as a scene's repository may ship, would take what is
/// written there to another place. Nothing is written then, and what the
/// folder is for is done without: the compiler reads the scene's own
/// tsconfig.json, and no check is skipped.
pub fn cache_dir(root: &Path) -> Option<PathBuf> {
    use std::io::Write;
    let dir = root.join(CACHE_DIR);
    let _ = std::fs::create_dir(&dir);
    if !own_cache_dir(root) {
        return None;
    }
    // Made by this call alone: a link under that name is not written through.
    let ignore = std::fs::File::options()
        .write(true)
        .create_new(true)
        .open(dir.join(".gitignore"));
    if let Ok(mut ignore) = ignore {
        let _ = ignore.write_all(b"*\n");
    }
    Some(dir)
}

/// Whether the scene has a `.dcl-cache/` that is a folder of its own, not a
/// link to one.
pub fn own_cache_dir(root: &Path) -> bool {
    let dir = root.join(CACHE_DIR);
    std::fs::symlink_metadata(dir).is_ok_and(|meta| meta.file_type().is_dir())
}

/// Writes `bytes` to the file `name` of [`cache_dir`], through a temporary
/// file that this call alone makes, under a name nobody can tell in advance,
/// and a rename: a reader never reads half of the file, and a link under
/// either name is replaced or left, never written through.
pub fn write_in_cache(root: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let not_own = || std::io::Error::other(".dcl-cache is not a folder of the scene");
    let dir = cache_dir(root).ok_or_else(not_own)?;
    let mut temporary = tempfile::Builder::new()
        .prefix(&format!(".{name}."))
        .suffix(".tmp")
        .tempfile_in(&dir)?;
    temporary.write_all(bytes)?;
    temporary.persist(dir.join(name))?;
    Ok(())
}

/// Where the compiler keeps its build info, in [`cache_dir`]: None when
/// there is no such folder to write to. A link under that name is removed:
/// the compiler would write through it.
pub fn build_info(root: &Path) -> Option<PathBuf> {
    cache_dir(root)?;
    let file = build_info_file(root);
    if file.is_symlink() {
        std::fs::remove_file(&file).ok()?;
    }
    Some(file)
}

/// Cap reads from `.dcl-cache/` so a repo-supplied link or oversized file
/// cannot hang or exhaust memory.
const MAX_CACHE_READ_BYTES: u64 = 16 * 1024 * 1024;

fn build_info_file(root: &Path) -> PathBuf {
    root.join(CACHE_DIR).join(TSBUILDINFO_NAME)
}

fn stamp_path(root: &Path) -> PathBuf {
    root.join(CACHE_DIR).join(STAMP_NAME)
}

/// Reads a plain file `name` inside the scene's own `.dcl-cache/` up to
/// [`MAX_CACHE_READ_BYTES`]. Returns `None` if `.dcl-cache` is a link, `name`
/// is not a regular file (e.g. a symlink or FIFO), or the file exceeds the cap.
fn read_in_cache(root: &Path, name: &str) -> Option<Vec<u8>> {
    use std::io::Read;
    if !own_cache_dir(root) {
        return None;
    }
    let path = root.join(CACHE_DIR).join(name);
    if !std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
        return None;
    }
    let file = std::fs::File::open(&path).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_CACHE_READ_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if (bytes.len() as u64) > MAX_CACHE_READ_BYTES {
        return None;
    }
    Some(bytes)
}

/// `path` relative to `root` with `/` separators; a path outside stays absolute.
fn rel_str(root: &Path, path: &Path) -> String {
    match path.strip_prefix(root) {
        Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
        Err(_) => path.to_string_lossy().into_owned(),
    }
}

fn mtime_ns(meta: &std::fs::Metadata) -> Option<u128> {
    let since = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some(since.as_nanos())
}

fn fingerprint(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    Some(format!("{}:{}", meta.len(), mtime_ns(&meta)?))
}

fn hash_file(path: &Path) -> Option<String> {
    let digest = Sha256::digest(std::fs::read(path).ok()?);
    Some(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn seen(root: &Path, rel: &str) -> Option<Seen> {
    let path = root.join(rel);
    let meta = std::fs::metadata(&path).ok()?;
    Some(Seen {
        rel: rel.to_string(),
        size: meta.len(),
        mtime_ns: mtime_ns(&meta)?,
        hash: hash_file(&path)?,
    })
}

/// Same size and mtime, or same size and hash (a save without an edit).
fn still_same(root: &Path, was: &Seen) -> bool {
    let path = root.join(&was.rel);
    let Ok(meta) = std::fs::metadata(&path) else {
        return false;
    };
    meta.len() == was.size
        && (mtime_ns(&meta) == Some(was.mtime_ns)
            || hash_file(&path).as_deref() == Some(was.hash.as_str()))
}

/// Every TypeScript or JavaScript file under the project outside
/// dependencies, build output and dot-prefixed paths, sorted — a file added
/// since the pass is not in the stamp's file list, so the set is compared.
/// A link to a folder is not followed: the walk stays in the scene and ends,
/// also when a folder links to itself. A file the compiler read through one
/// is in the stamp's file list all the same.
fn candidates(root: &Path) -> Vec<String> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') {
                continue;
            }
            let link = entry.file_type().is_ok_and(|kind| kind.is_symlink());
            if link && path.is_dir() {
                continue;
            }
            if path.is_dir() {
                if !matches!(&*name, "node_modules" | "bin") {
                    walk(root, &path, out);
                }
            } else if matches!(
                path.extension().and_then(|e| e.to_str()),
                Some("ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs")
            ) {
                out.push(rel_str(root, &path));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out.sort();
    out
}

/// tsbuildinfo's `fileNames` and `packageJsons`, relative to its own
/// directory, re-based onto the root; a file outside the root stays absolute.
/// TypeScript 7 names its own lib files without a folder (`lib.es5.d.ts`):
/// they are beside the compiler, `tsc`, and the stamp has them with it.
fn program_files(root: &Path, tsc: &Path) -> Option<Vec<String>> {
    let info_path = build_info_file(root);
    let info: serde_json::Value =
        serde_json::from_slice(&read_in_cache(root, TSBUILDINFO_NAME)?).ok()?;
    let base = info_path.parent()?;
    let compiler = tsc.parent()?;
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let names = info
        .get("fileNames")
        .or_else(|| info.get("program").and_then(|p| p.get("fileNames")))?
        .as_array()?;
    let packages = info.get("packageJsons").and_then(|names| names.as_array());
    let mut files = Vec::new();
    for name in names.iter().chain(packages.into_iter().flatten()) {
        let name = name.as_str()?;
        if !name.contains(['/', '\\']) && compiler.join(name).is_file() {
            continue;
        }
        let abs = base.join(name);
        files.push(rel_str(&root, &abs.canonicalize().unwrap_or(abs)));
    }
    Some(files)
}

/// tsconfig.json and everything it extends, each with its path as the stamp
/// names it, the nearest first: the files of the chain the effective
/// configuration is built from ([`crate::tsconfig::chain`]). None when that
/// chain is not complete, and then tsc runs.
fn tsconfig_chain(project: &Project) -> Option<Vec<String>> {
    let chain = crate::tsconfig::chain(&project.root);
    let files = chain.files.iter().rev();
    chain.complete.then(|| {
        files
            .map(|config| rel_str(&project.root, &config.file))
            .collect()
    })
}

/// Whether the pass the stamp records still stands for a check of `config`,
/// the file the compiler is to be given, with the compiler `tsc`.
pub fn unchanged(project: &Project, tsc: &Path, config: &Path) -> bool {
    let root = &project.root;
    let Some(text) = read_in_cache(root, STAMP_NAME) else {
        return false;
    };
    let Ok(stamp) = serde_json::from_slice::<Stamp>(&text) else {
        return false;
    };
    fingerprint(tsc).as_deref() == Some(stamp.tsc.as_str())
        && stamp.config == rel_str(root, config)
        && stamp.files.iter().any(|file| file.rel == stamp.config)
        && !stamp.files.is_empty()
        && stamp.files.iter().all(|f| still_same(root, f))
        && candidates(root) == stamp.candidates
}

/// Records a pass of `tsc` with `config`, the file it was given. Best-effort:
/// a stamp that cannot be written only costs the next build its shortcut.
pub fn record(project: &Project, tsc: &Path, config: &Path) {
    let root = &project.root;
    let stamp = (|| {
        let mut files = program_files(root, tsc)?;
        let config = rel_str(root, config);
        for link in tsconfig_chain(project)?.into_iter().chain([config.clone()]) {
            if !files.contains(&link) {
                files.push(link);
            }
        }
        Some(Stamp {
            tsc: fingerprint(tsc)?,
            config,
            files: files
                .iter()
                .map(|rel| seen(root, rel))
                .collect::<Option<_>>()?,
            candidates: candidates(root),
        })
    })();
    let Some(stamp) = stamp else {
        return forget(root);
    };
    if let Ok(json) = serde_json::to_vec(&stamp) {
        let _ = write_in_cache(root, STAMP_NAME, &json);
    }
}

pub fn forget(root: &Path) {
    if !own_cache_dir(root) {
        return;
    }
    let _ = std::fs::remove_file(stamp_path(root));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The compiler's build info, from the scene's folder.
    const TSBUILDINFO: &str = ".dcl-cache/tsbuildinfo";

    fn scene(tag: &str) -> Project {
        let root =
            std::env::temp_dir().join(format!("dcl-scene-cli-stamp-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for dir in [
            "src",
            "node_modules/typescript/lib",
            "node_modules/@dcl/sdk/types",
            CACHE_DIR,
        ] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        for (rel, text) in [
            ("node_modules/typescript/lib/tsc.js", "// tsc"),
            (
                "node_modules/@dcl/sdk/types/tsconfig.ecs7.json",
                r#"{ "compilerOptions": { "strict": true } }"#,
            ),
            (
                "tsconfig.json",
                r#"{ "extends": "@dcl/sdk/types/tsconfig.ecs7.json", "include": ["src/**/*.ts"] }"#,
            ),
            ("src/index.ts", "export const a = 1\n"),
            (
                TSBUILDINFO,
                r#"{ "fileNames": ["../src/index.ts"], "version": "7.0.2" }"#,
            ),
            ("scene.json", "{}"),
        ] {
            std::fs::write(root.join(rel), text).unwrap();
        }
        Project {
            root,
            scene_json: serde_json::json!({}),
        }
    }

    fn tsc(p: &Project) -> PathBuf {
        p.root.join("node_modules/typescript/lib/tsc.js")
    }

    /// The stamp of a check with the scene's own tsconfig.json.
    fn unchanged(p: &Project, tsc: &Path) -> bool {
        super::unchanged(p, tsc, &p.root.join("tsconfig.json"))
    }

    fn record(p: &Project, tsc: &Path) {
        super::record(p, tsc, &p.root.join("tsconfig.json"));
    }

    #[test]
    fn the_stamp_stands_until_something_tsc_would_read_moves() {
        let p = scene("stands");
        assert!(!unchanged(&p, &tsc(&p)), "no stamp, no shortcut");
        record(&p, &tsc(&p));
        assert!(unchanged(&p, &tsc(&p)));

        // Saves get an mtime of their own: two writes inside one tick of the
        // filesystem clock share one, and these saves keep the file's size.
        let src = p.root.join("src/index.ts");
        let was = std::fs::metadata(&src).unwrap().modified().unwrap();
        let save = |text: &str, after: u64| {
            std::fs::write(&src, text).unwrap();
            let at = was + std::time::Duration::from_secs(after);
            std::fs::File::options()
                .write(true)
                .open(&src)
                .unwrap()
                .set_modified(at)
                .unwrap();
            assert_eq!(std::fs::metadata(&src).unwrap().modified().unwrap(), at);
        };
        save(&std::fs::read_to_string(&src).unwrap(), 1);
        assert!(unchanged(&p, &tsc(&p)), "a touch is not a change");

        save("export const a = 2\n", 2);
        assert!(!unchanged(&p, &tsc(&p)), "an edit runs tsc");
        record(&p, &tsc(&p));
        assert!(unchanged(&p, &tsc(&p)));

        std::fs::write(p.root.join("src/new.ts"), "export {}\n").unwrap();
        assert!(!unchanged(&p, &tsc(&p)), "a new source runs tsc");
        std::fs::remove_file(p.root.join("src/new.ts")).unwrap();
        assert!(unchanged(&p, &tsc(&p)));

        std::fs::write(
            p.root
                .join("node_modules/@dcl/sdk/types/tsconfig.ecs7.json"),
            r#"{ "compilerOptions": { "strict": false } }"#,
        )
        .unwrap();
        assert!(!unchanged(&p, &tsc(&p)), "the extended tsconfig counts");
        record(&p, &tsc(&p));

        std::fs::write(tsc(&p), "// tsc 2").unwrap();
        assert!(
            !unchanged(&p, &tsc(&p)),
            "another compiler is another check"
        );
        record(&p, &tsc(&p));
        assert!(unchanged(&p, &tsc(&p)));

        forget(&p.root);
        assert!(!unchanged(&p, &tsc(&p)), "a failure leaves no stamp");
        let _ = std::fs::remove_dir_all(&p.root);
    }

    /// The chain as TypeScript reads `extends`: a list, a value without
    /// `.json`, a package specifier, a package folder. Each file is named
    /// once, the one that overrides first.
    #[test]
    fn the_chain_follows_extends_as_typescript_does() {
        let p = scene("extends");
        let write = |rel: &str, text: &str| {
            let path = p.root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        let chain = || tsconfig_chain(&p);
        let sdk = "node_modules/@dcl/sdk/types/tsconfig.ecs7.json";

        // Without the extension, as a path and as a package specifier.
        write(
            "tsconfig.json",
            r#"{ "extends": ["@dcl/sdk/types/tsconfig.ecs7", "./config/base"] }"#,
        );
        write("config/base.json", r#"{ "extends": "../config/strict" }"#);
        write("config/strict.json", r#"{ "extends": "kit" }"#);
        write(
            "node_modules/kit/package.json",
            r#"{ "tsconfig": "./configs/scene.json" }"#,
        );
        write(
            "node_modules/kit/configs/scene.json",
            r#"{ "extends": "plain" }"#,
        );
        write("node_modules/plain/tsconfig.json", "{}");
        assert_eq!(
            chain().unwrap(),
            [
                "tsconfig.json",
                // The later of a list overrides the earlier: it comes first.
                "config/base.json",
                "config/strict.json",
                "node_modules/kit/configs/scene.json",
                "node_modules/plain/tsconfig.json",
                sdk,
            ]
        );

        // Two files that extend one base: it is in the chain once.
        write("config/strict.json", r#"{ "extends": ["./shared"] }"#);
        write("config/shared.json", "{}");
        write(
            "tsconfig.json",
            r#"{ "extends": ["./config/shared.json", "./config/base.json"] }"#,
        );
        assert_eq!(
            chain().unwrap(),
            [
                "tsconfig.json",
                "config/base.json",
                "config/strict.json",
                "config/shared.json"
            ]
        );

        // A circle of files is the compiler's to report: no chain.
        write(
            "config/strict.json",
            r#"{ "extends": ["./base.json", "./shared"] }"#,
        );
        assert_eq!(chain(), None);
        write("config/strict.json", r#"{ "extends": ["./shared"] }"#);

        // A package of a folder above the scene's, as node resolves it: a
        // scene of a workspace, whose packages are in the workspace's folder.
        write("packages/scene/tsconfig.json", r#"{ "extends": "plain" }"#);
        let member = Project {
            root: p.root.join("packages/scene"),
            scene_json: serde_json::json!({}),
        };
        let above = p.root.join("node_modules/plain/tsconfig.json");
        assert_eq!(
            tsconfig_chain(&member).unwrap(),
            ["tsconfig.json".to_string(), above.display().to_string()]
        );

        // A link that names no file: no chain, and tsc runs.
        for missing in [
            r#""./config/none""#,
            r#""no-such-package""#,
            r#"["./config/base", "./none"]"#,
        ] {
            write("tsconfig.json", &format!(r#"{{ "extends": {missing} }}"#));
            assert_eq!(chain(), None, "{missing}");
        }
        let _ = std::fs::remove_dir_all(&p.root);
    }

    /// What TypeScript 7 writes: its own lib files by their name alone, and
    /// the package.json files it read. The lib files are the compiler's; a
    /// name that is no file of the compiler, nor of the scene, is no stamp.
    #[test]
    fn the_stamp_takes_the_file_names_typescript_7_writes() {
        let p = scene("ts7-names");
        let write = |rel: &str, text: &str| std::fs::write(p.root.join(rel), text).unwrap();
        write("node_modules/typescript/lib/lib.es5.d.ts", "// lib");
        write("package.json", "{}");
        let info = |lib: &str| {
            format!(
                r#"{{ "version": "7.0.2", "packageJsons": ["../package.json"],
                    "fileNames": ["{lib}", "../src/index.ts"] }}"#
            )
        };
        write(TSBUILDINFO, &info("lib.es5.d.ts"));
        record(&p, &tsc(&p));
        assert!(
            unchanged(&p, &tsc(&p)),
            "the compiler's lib file is its own"
        );

        write("package.json", r#"{ "type": "module" }"#);
        assert!(!unchanged(&p, &tsc(&p)), "a package.json it read counts");
        record(&p, &tsc(&p));
        assert!(unchanged(&p, &tsc(&p)));

        write(TSBUILDINFO, &info("lib.none.d.ts"));
        record(&p, &tsc(&p));
        assert!(!unchanged(&p, &tsc(&p)), "a file that is nowhere: no stamp");
        let _ = std::fs::remove_dir_all(&p.root);
    }

    /// A tsconfig with comments and trailing commas has a chain like any
    /// other, so a scene that has one is stamped too.
    #[test]
    fn a_tsconfig_with_comments_is_stamped_with_what_it_extends() {
        let p = scene("comments");
        let write = |rel: &str, text: &str| std::fs::write(p.root.join(rel), text).unwrap();
        write(
            "tsconfig.json",
            "\u{feff}{\r\n  // the SDK's settings\r\n  \"extends\": \
             \"@dcl/sdk/types/tsconfig.ecs7.json\", /* kept */\r\n  \"include\": \
             [\"src/**/*.ts\",],\r\n}\r\n",
        );
        let sdk = "node_modules/@dcl/sdk/types/tsconfig.ecs7.json";
        assert_eq!(tsconfig_chain(&p).unwrap(), ["tsconfig.json", sdk]);
        record(&p, &tsc(&p));
        assert!(unchanged(&p, &tsc(&p)));
        write(sdk, r#"{ "compilerOptions": { "strict": false, } }"#);
        assert!(!unchanged(&p, &tsc(&p)), "the extended tsconfig counts");
        let _ = std::fs::remove_dir_all(&p.root);
    }

    /// The stamp is of the configuration the compiler got: the effective
    /// one when the chain has settings TypeScript 7 does not take. Another
    /// file given, or another content of it, is another check.
    #[test]
    fn the_stamp_is_of_the_configuration_the_compiler_was_given() {
        let p = scene("given");
        let sdk = p
            .root
            .join("node_modules/@dcl/sdk/types/tsconfig.ecs7.json");
        let own = p.root.join("tsconfig.json");
        // No setting to neutralise: the compiler reads the scene's file.
        assert_eq!(crate::tsconfig::config_file(&p.root), own);
        super::record(&p, &tsc(&p), &own);
        assert!(super::unchanged(&p, &tsc(&p), &own));

        // The installed SDK now sets what every published one does: the
        // compiler gets the effective configuration, which no stamp is of.
        std::fs::write(
            &sdk,
            r#"{ "compilerOptions": { "strict": true, "suppressExcessPropertyErrors": false } }"#,
        )
        .unwrap();
        let effective = crate::tsconfig::config_file(&p.root);
        assert_eq!(effective, crate::tsconfig::effective_file(&p.root));
        assert!(!super::unchanged(&p, &tsc(&p), &effective));
        super::record(&p, &tsc(&p), &effective);
        assert!(super::unchanged(&p, &tsc(&p), &effective));
        assert!(!super::unchanged(&p, &tsc(&p), &own), "another file given");

        // A setting of the SDK's file that reaches the compiler.
        std::fs::write(
            &sdk,
            r#"{ "compilerOptions": { "strict": false, "suppressExcessPropertyErrors": false } }"#,
        )
        .unwrap();
        assert_eq!(crate::tsconfig::config_file(&p.root), effective);
        assert!(!super::unchanged(&p, &tsc(&p), &effective));
        super::record(&p, &tsc(&p), &effective);
        assert!(super::unchanged(&p, &tsc(&p), &effective));

        // The effective configuration alone: as when this CLI comes to read
        // the same chain another way.
        let text = std::fs::read_to_string(&effective).unwrap();
        std::fs::write(
            &effective,
            text.replace("\"strict\": false", "\"strict\": true"),
        )
        .unwrap();
        assert!(!super::unchanged(&p, &tsc(&p), &effective));

        // A stamp from before the configuration was recorded is of nothing.
        super::record(&p, &tsc(&p), &effective);
        let stamp = stamp_path(&p.root);
        let mut old: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&stamp).unwrap()).unwrap();
        old.as_object_mut().unwrap().remove("config");
        std::fs::write(&stamp, old.to_string()).unwrap();
        assert!(!super::unchanged(&p, &tsc(&p), &effective));
        let _ = std::fs::remove_dir_all(&p.root);
    }

    /// Every build left `.dcl-cache/` untracked in the scene's repository.
    #[test]
    fn the_cache_folder_ignores_itself_and_the_scene_s_ignore_file_is_not_touched() {
        let p = scene("ignore");
        std::fs::write(p.root.join(".gitignore"), "node_modules\n").unwrap();
        assert_eq!(cache_dir(&p.root), Some(p.root.join(".dcl-cache")));
        let own = p.root.join(".dcl-cache/.gitignore");
        assert_eq!(std::fs::read_to_string(&own).unwrap(), "*\n");
        assert_eq!(
            std::fs::read_to_string(p.root.join(".gitignore")).unwrap(),
            "node_modules\n"
        );
        std::fs::write(&own, "tsbuildinfo\n").unwrap();
        cache_dir(&p.root);
        assert_eq!(std::fs::read_to_string(&own).unwrap(), "tsbuildinfo\n");

        std::fs::remove_file(&own).unwrap();
        record(&p, &tsc(&p));
        assert!(own.is_file(), "a recorded pass leaves the folder ignored");
        let _ = std::fs::remove_dir_all(&p.root);
    }

    /// A scene's repository may ship `.dcl-cache`, or a file of it, as a
    /// link: nothing is written through it. With the folder a link there is
    /// no cache, no stamp and no build info; a link in the folder is
    /// replaced by the file, or removed.
    #[cfg(unix)]
    #[test]
    fn a_link_in_the_place_of_the_cache_folder_or_of_its_files_is_not_written_through() {
        use std::os::unix::fs::symlink;
        let p = scene("link");
        let outside = tempfile::tempdir().unwrap();
        let outside = outside.path();
        let cache = p.root.join(".dcl-cache");
        let listed = |dir: &Path| {
            let all = std::fs::read_dir(dir).unwrap();
            let mut all: Vec<_> = all.map(|entry| entry.unwrap().file_name()).collect();
            all.sort();
            all
        };

        std::fs::remove_dir_all(&cache).unwrap();
        symlink(outside, &cache).unwrap();
        assert_eq!(cache_dir(&p.root), None);
        assert!(!own_cache_dir(&p.root));
        assert!(write_in_cache(&p.root, "tscheck.json", b"{}").is_err());
        assert_eq!(build_info(&p.root), None);
        record(&p, &tsc(&p));
        assert!(listed(outside).is_empty(), "{:?}", listed(outside));
        assert!(!unchanged(&p, &tsc(&p)), "no pass is recorded");

        // The folder is the scene's own, and three of its files are links,
        // one to a file that is not there.
        std::fs::remove_file(&cache).unwrap();
        std::fs::create_dir(&cache).unwrap();
        let kept = outside.join("kept");
        std::fs::write(&kept, "kept").unwrap();
        symlink(outside.join("new"), cache.join(".gitignore")).unwrap();
        symlink(&kept, cache.join("tscheck.json")).unwrap();
        symlink(&kept, cache.join("tsbuildinfo")).unwrap();
        assert_eq!(build_info(&p.root), Some(cache.join("tsbuildinfo")));
        assert!(!cache.join("tsbuildinfo").exists(), "the link is removed");
        std::fs::write(
            cache.join("tsbuildinfo"),
            r#"{"fileNames":["../src/index.ts"]}"#,
        )
        .unwrap();
        record(&p, &tsc(&p));
        assert!(unchanged(&p, &tsc(&p)));
        assert!(!cache.join("tscheck.json").is_symlink());
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), "kept");
        assert_eq!(listed(outside), ["kept"], "no file is made past a link");
        assert_eq!(
            listed(&cache),
            [".gitignore", "tsbuildinfo", "tscheck.json"],
            "no temporary file is left"
        );
        let _ = std::fs::remove_dir_all(&p.root);
    }

    #[test]
    fn only_sources_count_as_candidates() {
        let p = scene("candidates");
        record(&p, &tsc(&p));
        for rel in [
            "bin/index.js",
            ".dcl-one-scratch.ts",
            ".dcl-one/entrypoint.ts",
            "node_modules/x.ts",
        ] {
            let path = p.root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        assert!(unchanged(&p, &tsc(&p)), "{:?}", candidates(&p.root));
        std::fs::create_dir_all(p.root.join("assets/scene")).unwrap();
        std::fs::write(p.root.join("assets/scene/entity-names.ts"), "").unwrap();
        assert!(!unchanged(&p, &tsc(&p)));
        let _ = std::fs::remove_dir_all(&p.root);
    }

    /// A folder that links to itself, twice, and a link to the top of the
    /// disk: none is followed, so the walk ends at once. A link to a file is
    /// a file of the scene.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_folder_is_not_walked() {
        use std::os::unix::fs::symlink;
        let p = scene("candidate-links");
        let before = candidates(&p.root);
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("other.ts"), "").unwrap();
        for (target, link) in [(".", "again"), (".", "and-again"), ("/", "disk")] {
            symlink(target, p.root.join("src").join(link)).unwrap();
        }
        symlink(outside.path(), p.root.join("src/folder")).unwrap();
        let started = std::time::Instant::now();
        assert_eq!(candidates(&p.root), before);
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        symlink(
            outside.path().join("other.ts"),
            p.root.join("src/linked.ts"),
        )
        .unwrap();
        assert!(candidates(&p.root).contains(&"src/linked.ts".to_string()));
        let _ = std::fs::remove_dir_all(&p.root);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_cache_dir_or_stamp_is_neither_read_nor_deleted() {
        use std::os::unix::fs::symlink;
        let p = scene("symlink-forget");
        record(&p, &tsc(&p));
        let valid_stamp = std::fs::read(stamp_path(&p.root)).unwrap();

        let outside = tempfile::tempdir().unwrap();
        let outside_stamp = outside.path().join(STAMP_NAME);
        std::fs::write(&outside_stamp, &valid_stamp).unwrap();
        let outside_info = outside.path().join(TSBUILDINFO_NAME);
        std::fs::write(&outside_info, r#"{"fileNames":["../src/index.ts"]}"#).unwrap();

        // Symlinked .dcl-cache: forget must not delete outside files; unchanged and
        // program_files must ignore them.
        std::fs::remove_dir_all(p.root.join(CACHE_DIR)).unwrap();
        symlink(outside.path(), p.root.join(CACHE_DIR)).unwrap();
        assert!(!unchanged(&p, &tsc(&p)));
        assert!(program_files(&p.root, &tsc(&p)).is_none());
        forget(&p.root);
        assert!(outside_stamp.is_file(), "outside stamp must stay intact");

        // Real .dcl-cache with symlinked tscheck.json / tsbuildinfo: not read.
        std::fs::remove_file(p.root.join(CACHE_DIR)).unwrap();
        std::fs::create_dir(p.root.join(CACHE_DIR)).unwrap();
        symlink(&outside_stamp, stamp_path(&p.root)).unwrap();
        symlink(&outside_info, build_info_file(&p.root)).unwrap();
        assert!(!unchanged(&p, &tsc(&p)));
        assert!(program_files(&p.root, &tsc(&p)).is_none());
        let _ = std::fs::remove_dir_all(&p.root);
    }
}
